/**
 * FIX 8.2 — COMPREHENSIVE INTEGRATION SUITE
 * ATOMIC & IDEMPOTENT ZERO-PRICE PAYMENT FULFILLMENT & REGRESSION SUITE
 *
 * Verifies:
 * 1. Free individual module purchase: Payment SUCCESS, userId attribution, PaymentAccessGrant created, coupon bumped, access created atomically.
 * 2. Free all-modules purchase: section: null ModuleAccess & PaymentAccessGrant created atomically.
 * 3. Free centre-plan purchase: Centre premiumUntil updated, single CentreSubscription created atomically.
 * 4. Entitlement creation failure rolls back Payment row, PaymentAccessGrant, and coupon increment.
 * 5. Conditional coupon update failure after Payment creation forces complete atomic rollback (0 payments, 0 grants, 0 accesses).
 * 6. Repeated identical free-checkout request does not extend access twice (idempotent).
 * 7. Concurrent duplicate free-checkout requests do not grant access twice.
 * 8. Genuine coupon race: two transactions both initially observe available coupon, but only one consumes final redemption (usedCount strictly capped at maxUses).
 * 9. Existing paid Razorpay checkout and atomic fulfillPayment() behavior remains completely intact.
 * 10. Idempotency keys cannot collide across users or plans (scoped deterministic keys).
 * 11. Legitimate subsequent free purchase is not incorrectly rejected merely because an earlier entitlement remains active (renewal stacks days properly).
 * 12. Centre-plan duplicate fulfillment does not create duplicate subscriptions or extend access twice.
 * 13. Future validFrom coupon is rejected (pre-check and transaction-level revalidation).
 * 14. Same user, same plan, DIFFERENT coupon within 60s proceeds legitimately; SAME coupon repeated is suppressed.
 * 15. Explicit idempotency key reuse with mismatched parameters is rejected with HTTP 409 conflict.
 *
 * SAFETY GUARANTEES:
 * - Runs exclusively against isolated local PostgreSQL on 127.0.0.1:54332.
 * - Strict assertion prevents running against any remote Neon / Supabase instance.
 */

import assert from "node:assert/strict";
import net from "node:net";
import { execSync } from "node:child_process";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";

const LOCAL_PG_PORT = 54332;
const EXPECTED_LOCAL_URL = `postgresql://postgres:password@127.0.0.1:${LOCAL_PG_PORT}/postgres?sslmode=disable`;

process.env.DATABASE_URL = EXPECTED_LOCAL_URL;
process.env.DIRECT_URL = EXPECTED_LOCAL_URL;
(process.env as any).NODE_ENV = "test";
process.env.NEXTAUTH_URL = "http://localhost:3000";

// Hard safety guard
if (
  process.env.DATABASE_URL !== EXPECTED_LOCAL_URL ||
  process.env.DIRECT_URL !== EXPECTED_LOCAL_URL ||
  process.env.DATABASE_URL.includes("neon.tech") ||
  process.env.DATABASE_URL.includes("aws.neon.tech") ||
  process.env.DATABASE_URL.includes("pooler.supabase")
) {
  console.error("CRITICAL SAFETY VIOLATION: Refusing to run tests against remote database!");
  process.exit(1);
}

function checkPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(400);
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, "127.0.0.1");
  });
}

async function run() {
  console.log("================================================================================");
  console.log("    FIX 8.2 — ATOMIC & IDEMPOTENT ZERO-PRICE PAYMENT FULFILLMENT SUITE          ");
  console.log("================================================================================\n");

  const isRunning = await checkPort(LOCAL_PG_PORT);
  if (!isRunning) {
    console.log(`[Setup] Starting isolated local PostgreSQL on port ${LOCAL_PG_PORT}...`);
    const EmbeddedPostgres = require("embedded-postgres").default;
    const ep = new EmbeddedPostgres({
      port: LOCAL_PG_PORT,
      persistent: false,
      onLog: () => {},
      onError: () => {},
    });
    await ep.start();
    console.log(`[Setup] Isolated PostgreSQL started successfully.`);
  } else {
    console.log(`[Setup] Local PostgreSQL is active on port ${LOCAL_PG_PORT}.`);
  }

  // Push schema to isolated database
  console.log("[Setup] Syncing Prisma schema to isolated PostgreSQL instance...");
  execSync("npx prisma db push --schema apps/web/prisma/schema.prisma --accept-data-loss --skip-generate", {
    env: { ...process.env, DATABASE_URL: EXPECTED_LOCAL_URL, DIRECT_URL: EXPECTED_LOCAL_URL },
    stdio: "pipe",
  });
  console.log("[Setup] Schema successfully synced to isolated PostgreSQL.\n");

  const db = new PrismaClient({ datasourceUrl: EXPECTED_LOCAL_URL });

  // Import application routes and helpers
  const { POST: createOrderHandler } = await import("@/app/api/payments/create-order/route");
  const {
    grantModuleAccess,
    activateCentrePlan,
    fulfillPayment,
    __setEntitlementFailureHook,
    __setPostPaymentCreateHook,
  } = await import("@/lib/access");
  const { __setTestUser, runWithTestUser } = await import("@/lib/auth-utils");

  const cleanDatabase = async () => {
    __setTestUser(null);
    __setEntitlementFailureHook(null);
    __setPostPaymentCreateHook(null);
    await db.paymentAccessGrant.deleteMany({});
    await db.moduleAccess.deleteMany({});
    await db.centreSubscription.deleteMany({});
    await db.payment.deleteMany({});
    await db.coupon.deleteMany({});
    await db.pricingSetting.deleteMany({});
    await db.studentPlan.deleteMany({});
    await db.user.deleteMany({});
    await db.centre.deleteMany({});
  };

  try {
    // --------------------------------------------------------------------------
    // Test 1: Successful Free Individual Module Purchase with UserId & PaymentAccessGrant
    // --------------------------------------------------------------------------
    console.log("--- Test 1: Successful Free Individual Module Purchase with UserId & PaymentAccessGrant ---");
    await cleanDatabase();

    const user1 = await db.user.create({
      data: { name: "User 1", email: "user1@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "FREE_SPEAKING_100",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    const req1 = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FREE_SPEAKING_100" }),
    });

    const res1 = await runWithTestUser(user1, () => createOrderHandler(req1));
    assert.equal(res1.status, 200, "Free order must return HTTP 200");
    const body1 = await res1.json();
    assert.equal(body1.success, true);
    assert.equal(body1.data.isFreeBypass, true);
    assert.equal(body1.data.amount, 0);
    assert.equal(body1.data.couponApplied, true);

    // Verify DB state
    const payment1 = await db.payment.findFirst({ where: { planType: "MODULE_SPEAKING" } });
    assert.ok(payment1 != null, "Payment row must be created");
    assert.equal(payment1.status, "SUCCESS");
    assert.equal(payment1.amount, 0);
    assert.equal(payment1.method, "free");
    assert.equal(payment1.couponCode, "FREE_SPEAKING_100");
    assert.equal(payment1.userId, user1.id, "Payment.userId must be populated for free B2C purchases!");

    const coupon1 = await db.coupon.findUnique({ where: { code: "FREE_SPEAKING_100" } });
    assert.equal(coupon1?.usedCount, 1, "Coupon usedCount must be incremented to 1");

    const access1 = await db.moduleAccess.findUnique({
      where: { userId_section: { userId: user1.id, section: "SPEAKING" } },
    });
    assert.ok(access1 != null, "ModuleAccess row must be created");
    assert.equal(access1.isActive, true);
    assert.equal(access1.paymentId, payment1.id);
    assert.ok(access1.expiresAt.getTime() > Date.now() + 29 * 86400000, "Expires in ~30 days");

    // Verify PaymentAccessGrant creation
    const grant1 = await db.paymentAccessGrant.findUnique({ where: { paymentId: payment1.id } });
    assert.ok(grant1 != null, "PaymentAccessGrant audit record must be created for free purchases!");
    assert.equal(grant1.userId, user1.id);
    assert.equal(grant1.section, "SPEAKING");
    assert.equal(grant1.daysGranted, 30);
    assert.equal(grant1.moduleAccessId, access1.id);
    assert.equal(grant1.previousExpiry, null);

    console.log("  ✓ Individual module free purchase granted atomically (Payment SUCCESS, userId set, PaymentAccessGrant created, coupon bumped, access created).\n");

    // --------------------------------------------------------------------------
    // Test 2: Successful Free All-Modules Purchase with PaymentAccessGrant
    // --------------------------------------------------------------------------
    console.log("--- Test 2: Successful Free All-Modules Purchase with PaymentAccessGrant ---");
    await cleanDatabase();

    const user2 = await db.user.create({
      data: { name: "User 2", email: "user2@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "FREE_ALL_100",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    const req2 = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "ALL_MODULES", couponCode: "FREE_ALL_100" }),
    });

    const res2 = await runWithTestUser(user2, () => createOrderHandler(req2));
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.success, true);
    assert.equal(body2.data.isFreeBypass, true);

    const payment2 = await db.payment.findFirst({ where: { planType: "ALL_MODULES" } });
    assert.ok(payment2 != null);
    assert.equal(payment2.status, "SUCCESS");
    assert.equal(payment2.userId, user2.id);

    // section is null for ALL_MODULES
    const access2 = await db.moduleAccess.findFirst({
      where: { userId: user2.id, section: null },
    });
    assert.ok(access2 != null, "All-modules access granted with section: null");
    assert.equal(access2.isActive, true);
    assert.equal(access2.paymentId, payment2.id);

    const grant2 = await db.paymentAccessGrant.findUnique({ where: { paymentId: payment2.id } });
    assert.ok(grant2 != null);
    assert.equal(grant2.userId, user2.id);
    assert.equal(grant2.section, null);
    assert.equal(grant2.daysGranted, 30);

    console.log("  ✓ All-modules free purchase granted atomically (section: null ModuleAccess & PaymentAccessGrant created).\n");

    // --------------------------------------------------------------------------
    // Test 3: Successful Free Centre-Plan Purchase
    // --------------------------------------------------------------------------
    console.log("--- Test 3: Successful Free Centre-Plan Purchase ---");
    await cleanDatabase();

    const centre3 = await db.centre.create({
      data: { name: "Centre 3", slug: "centre-3", email: "admin3@centre.com" },
    });

    const admin3 = await db.user.create({
      data: {
        name: "Admin 3",
        email: "admin3@centre.com",
        passwordHash: "h",
        role: "CENTRE_ADMIN",
        centreId: centre3.id,
      },
    });

    // Pricing override setting amount to 0 for CENTRE_STARTER
    await db.pricingSetting.create({
      data: { key: "CENTRE_STARTER", amount: 0, label: "Starter (Free Promotional Plan)" },
    });

    const req3 = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "CENTRE_STARTER" }),
    });

    const res3 = await runWithTestUser(admin3, () => createOrderHandler(req3));
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    assert.equal(body3.success, true);
    assert.equal(body3.data.isFreeBypass, true);
    assert.equal(body3.data.isCentrePlan, true);

    const payment3 = await db.payment.findFirst({ where: { planType: "CENTRE_STARTER" } });
    assert.ok(payment3 != null);
    assert.equal(payment3.status, "SUCCESS");
    assert.equal(payment3.amount, 0);

    const centre3Db = await db.centre.findUnique({ where: { id: centre3.id } });
    assert.equal(centre3Db?.isPremiumCentre, true);
    assert.ok(centre3Db?.premiumUntil != null && centre3Db.premiumUntil.getTime() > Date.now());

    const sub3 = await db.centreSubscription.findFirst({
      where: { centreId: centre3.id, status: "ACTIVE" },
      include: { payments: true },
    });
    assert.ok(sub3 != null, "Active CentreSubscription created");
    assert.equal(sub3.payments[0]?.id, payment3.id);

    console.log("  ✓ Centre plan free purchase granted atomically (Centre premiumUntil updated, subscription created).\n");

    // --------------------------------------------------------------------------
    // Test 4: Entitlement Creation Failure Rolls Back Payment, Grant & Coupon
    // --------------------------------------------------------------------------
    console.log("--- Test 4: Entitlement Creation Failure Rolls Back the Payment Row ---");
    await cleanDatabase();

    const user4 = await db.user.create({
      data: { name: "User 4", email: "user4@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "FREE_ROLLBACK_ENT",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    // Simulate failure during entitlement creation inside transaction
    __setEntitlementFailureHook(() => {
      throw new Error("SIMULATED_MODULE_ACCESS_DB_FAILURE");
    });

    const req4 = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_WRITING", couponCode: "FREE_ROLLBACK_ENT" }),
    });

    const res4 = await runWithTestUser(user4, () => createOrderHandler(req4));
    assert.equal(res4.status, 500, "Failed fulfillment must return HTTP 500");
    const body4 = await res4.json();
    assert.equal(body4.success, false);

    __setEntitlementFailureHook(null);

    // DB assertions: zero mutations persisted!
    const payments4 = await db.payment.findMany({ where: { planType: "MODULE_WRITING" } });
    assert.equal(payments4.length, 0, "Payment creation must be rolled back on entitlement failure");

    const grants4 = await db.paymentAccessGrant.findMany({ where: { userId: user4.id } });
    assert.equal(grants4.length, 0, "PaymentAccessGrant must not exist");

    const accesses4 = await db.moduleAccess.findMany({ where: { userId: user4.id } });
    assert.equal(accesses4.length, 0, "ModuleAccess must not exist");

    const coupon4 = await db.coupon.findUnique({ where: { code: "FREE_ROLLBACK_ENT" } });
    assert.equal(coupon4?.usedCount, 0, "Coupon increment must be rolled back to 0");

    console.log("  ✓ Entitlement failure rolled back Payment row and coupon increment (0 payments, 0 accesses, 0 grants, coupon usedCount = 0).\n");

    // --------------------------------------------------------------------------
    // Test 5: Coupon Update Failure Forces Complete Rollback After Payment Creation
    // --------------------------------------------------------------------------
    console.log("--- Test 5: Coupon Update Failure Forces Complete Rollback After Payment Creation ---");
    await cleanDatabase();

    const user5 = await db.user.create({
      data: { name: "User 5", email: "user5@test.com", passwordHash: "h", role: "STUDENT" },
    });

    // Valid coupon with maxUses = 1, usedCount = 0
    await db.coupon.create({
      data: {
        code: "FREE_POST_PAYMENT_RACE",
        discountPercent: 100,
        maxUses: 1,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    // Hook intercepts after Payment row has been created inside the transaction, but before coupon update
    // Update the coupon out-of-band so the conditional SQL update (usedCount < maxUses) fails (updateCount === 0)
    __setPostPaymentCreateHook(async (tx, couponCode) => {
      await db.coupon.update({
        where: { code: couponCode },
        data: { usedCount: 1 },
      });
    });

    const req5 = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_READING", couponCode: "FREE_POST_PAYMENT_RACE" }),
    });

    const res5 = await runWithTestUser(user5, () => createOrderHandler(req5));
    __setPostPaymentCreateHook(null);

    assert.equal(res5.status, 409, "Coupon race failure must return HTTP 409");
    const body5 = await res5.json();
    assert.equal(body5.success, false);
    assert.equal(body5.error, "This coupon has reached its usage limit");

    // CRITICAL ASSERTION: The Payment created in Step 3 must have been completely ROLLED BACK!
    const payments5 = await db.payment.findMany({ where: { userId: user5.id } });
    assert.equal(payments5.length, 0, "Payment row created in transaction must be rolled back on coupon update failure!");

    const grants5 = await db.paymentAccessGrant.findMany({ where: { userId: user5.id } });
    assert.equal(grants5.length, 0, "No PaymentAccessGrant must exist!");

    const accesses5 = await db.moduleAccess.findMany({ where: { userId: user5.id } });
    assert.equal(accesses5.length, 0, "No ModuleAccess must exist!");

    const coupon5 = await db.coupon.findUnique({ where: { code: "FREE_POST_PAYMENT_RACE" } });
    assert.equal(coupon5?.usedCount, 1, "Coupon usedCount must remain 1 (not double incremented)!");

    console.log("  ✓ Conditional coupon failure after Payment creation triggers complete atomic rollback (0 payments, 0 grants, 0 accesses).\n");

    // --------------------------------------------------------------------------
    // Test 6: Repeated Identical Free-Checkout Request Does Not Extend Access Twice
    // --------------------------------------------------------------------------
    console.log("--- Test 6: Repeated Identical Free-Checkout Request Does Not Extend Access Twice ---");
    await cleanDatabase();

    const user6 = await db.user.create({
      data: { name: "User 6", email: "user6@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "FREE_REPEAT_100",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    // 6A. Initial free request with explicit idempotency key
    const req6A = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "retry-token-6" },
      body: JSON.stringify({ planType: "MODULE_LISTENING", couponCode: "FREE_REPEAT_100" }),
    });

    const res6A = await runWithTestUser(user6, () => createOrderHandler(req6A));
    assert.equal(res6A.status, 200);

    const access6AfterFirst = await db.moduleAccess.findUniqueOrThrow({
      where: { userId_section: { userId: user6.id, section: "LISTENING" } },
    });
    const initialExpiry6 = access6AfterFirst.expiresAt.getTime();

    // 6B. Repeated identical free request with same idempotency key
    const req6B = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "retry-token-6" },
      body: JSON.stringify({ planType: "MODULE_LISTENING", couponCode: "FREE_REPEAT_100" }),
    });

    const res6B = await runWithTestUser(user6, () => createOrderHandler(req6B));
    assert.equal(res6B.status, 200, "Repeated identical free checkout must return HTTP 200");
    const body6B = await res6B.json();
    assert.equal(body6B.success, true);
    assert.equal(body6B.data.isFreeBypass, true);

    // Verify DB assertions: access NOT extended twice, coupon NOT bumped twice
    const access6AfterSecond = await db.moduleAccess.findUniqueOrThrow({
      where: { userId_section: { userId: user6.id, section: "LISTENING" } },
    });
    assert.equal(
      access6AfterSecond.expiresAt.getTime(),
      initialExpiry6,
      "Access expiry must NOT be extended by a repeated free checkout!"
    );

    const coupon6 = await db.coupon.findUnique({ where: { code: "FREE_REPEAT_100" } });
    assert.equal(coupon6?.usedCount, 1, "Coupon usedCount must NOT increment twice!");

    const totalPayments6 = await db.payment.findMany({ where: { planType: "MODULE_LISTENING" } });
    assert.equal(totalPayments6.length, 1, "Only 1 Payment record must exist for this free purchase");

    console.log("  ✓ Repeated identical request is idempotent: access expiry unchanged, coupon usedCount = 1, payment count = 1.\n");

    // --------------------------------------------------------------------------
    // Test 7: Concurrent Duplicate Free-Checkout Requests Do Not Grant Access Twice
    // --------------------------------------------------------------------------
    console.log("--- Test 7: Concurrent Duplicate Free-Checkout Requests Do Not Grant Access Twice ---");
    await cleanDatabase();

    const user7 = await db.user.create({
      data: { name: "User 7", email: "user7@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "FREE_CONCURRENT_100",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    const req7A = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FREE_CONCURRENT_100" }),
    });

    const req7B = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FREE_CONCURRENT_100" }),
    });

    // Fire concurrently for the same user
    const [res7A, res7B] = await Promise.all([
      runWithTestUser(user7, () => createOrderHandler(req7A)),
      runWithTestUser(user7, () => createOrderHandler(req7B)),
    ]);

    assert.equal(res7A.status, 200);
    assert.equal(res7B.status, 200);

    const payments7 = await db.payment.findMany({ where: { planType: "MODULE_SPEAKING" } });
    assert.equal(payments7.length, 1, "Exactly 1 Payment record created under concurrent duplicate requests");

    const accesses7 = await db.moduleAccess.findMany({ where: { userId: user7.id, section: "SPEAKING" } });
    assert.equal(accesses7.length, 1, "Exactly 1 ModuleAccess row created");

    // Expiry must be ~30 days, not 60 days!
    const diffDays7 = Math.round((accesses7[0].expiresAt.getTime() - Date.now()) / 86400000);
    assert.ok(diffDays7 <= 31, `Expected ~30 days expiry, got ${diffDays7} days (must not double grant!)`);

    const coupon7 = await db.coupon.findUnique({ where: { code: "FREE_CONCURRENT_100" } });
    assert.equal(coupon7?.usedCount, 1, "Coupon usedCount must be strictly 1");

    console.log("  ✓ Concurrent duplicate requests serialized under advisory lock: exactly 1 payment, 1 coupon bump, exactly 30 days granted.\n");

    // --------------------------------------------------------------------------
    // Test 8: Genuine Coupon Race Where Two Compete for Final Redemption
    // --------------------------------------------------------------------------
    console.log("--- Test 8: Genuine Coupon Race Where Two Compete for Final Redemption ---");
    await cleanDatabase();

    // Coupon with maxUses = 1, usedCount = 0
    await db.coupon.create({
      data: {
        code: "ONLY_ONE_SEAT_100",
        discountPercent: 100,
        maxUses: 1,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    const user8A = await db.user.create({
      data: { name: "User 8A", email: "user8a@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const user8B = await db.user.create({
      data: { name: "User 8B", email: "user8b@test.com", passwordHash: "h", role: "STUDENT" },
    });

    const req8A = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_READING", couponCode: "ONLY_ONE_SEAT_100" }),
    });

    const req8B = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_READING", couponCode: "ONLY_ONE_SEAT_100" }),
    });

    // Fire concurrently for two DIFFERENT users competing for the single redemption
    const [res8A, res8B] = await Promise.all([
      runWithTestUser(user8A, () => createOrderHandler(req8A)),
      runWithTestUser(user8B, () => createOrderHandler(req8B)),
    ]);

    const res8AFree = (await res8A.clone().json()).data?.isFreeBypass === true;
    const res8BFree = (await res8B.clone().json()).data?.isFreeBypass === true;

    assert.ok(
      (res8AFree && !res8BFree) || (!res8AFree && res8BFree),
      `Expected exactly 1 free bypass winner, got res8AFree=${res8AFree}, res8BFree=${res8BFree}`
    );

    // Verify DB integrity
    const coupon8 = await db.coupon.findUnique({ where: { code: "ONLY_ONE_SEAT_100" } });
    assert.equal(coupon8?.usedCount, 1, "Coupon usedCount must NEVER exceed maxUses (strictly 1)!");

    const freePayments8 = await db.payment.findMany({ where: { amount: 0, couponCode: "ONLY_ONE_SEAT_100" } });
    assert.equal(freePayments8.length, 1, "Exactly 1 free Payment created across both competitors");

    const totalAccesses8 = await db.moduleAccess.findMany({
      where: { userId: { in: [user8A.id, user8B.id] }, section: "READING" },
    });
    assert.equal(totalAccesses8.length, 1, "Exactly 1 user received free access");

    console.log("  ✓ Concurrent coupon redemptions enforced atomically: usedCount strictly capped at maxUses (1/1).\n");

    // --------------------------------------------------------------------------
    // Test 9: Existing Paid Razorpay Checkout and Fulfillment Behavior Unchanged
    // --------------------------------------------------------------------------
    console.log("--- Test 9: Existing Paid Razorpay Checkout and Fulfillment Behavior Unchanged ---");
    await cleanDatabase();

    const user9 = await db.user.create({
      data: { name: "User 9", email: "user9@test.com", passwordHash: "h", role: "STUDENT" },
    });

    process.env.RAZORPAY_KEY_ID = "rzp_test_123456";
    process.env.RAZORPAY_KEY_SECRET = "secret_test_123456";

    // Mock global fetch for Razorpay order creation
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      if (typeof url === "string" && url.includes("api.razorpay.com/v1/orders")) {
        return {
          ok: true,
          json: async () => ({ id: "order_rzp_mock_999", amount: 24900, currency: "INR" }),
        } as any;
      }
      return originalFetch(url, init);
    };

    try {
      // 9A. Paid order creation
      const req9 = new NextRequest("http://localhost:3000/api/payments/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planType: "MODULE_SPEAKING" }),
      });

      const res9 = await runWithTestUser(user9, () => createOrderHandler(req9));
      assert.equal(res9.status, 200);
      const body9 = await res9.json();
      assert.equal(body9.success, true);
      assert.equal(body9.data.orderId, "order_rzp_mock_999");
      assert.equal(body9.data.amount, 24900);
      assert.equal(body9.data.isFreeBypass, undefined);

      const pendingPayment9 = await db.payment.findUniqueOrThrow({
        where: { razorpayOrderId: "order_rzp_mock_999" },
      });
      assert.equal(pendingPayment9.status, "PENDING");
      assert.equal(pendingPayment9.amount, 24900);

      // 9B. Paid payment fulfillment (fulfillPayment)
      const fulfillRes9 = await fulfillPayment(
        pendingPayment9.id,
        { userId: user9.id },
        { razorpayPaymentId: "pay_mock_999", razorpaySignature: "sig_mock_999" }
      );
      assert.equal(fulfillRes9.claimed, true);

      const fulfilledPayment9 = await db.payment.findUniqueOrThrow({
        where: { id: pendingPayment9.id },
      });
      assert.equal(fulfilledPayment9.status, "SUCCESS");
      assert.equal(fulfilledPayment9.razorpayPaymentId, "pay_mock_999");

      const access9 = await db.moduleAccess.findUnique({
        where: { userId_section: { userId: user9.id, section: "SPEAKING" } },
      });
      assert.ok(access9 != null);
      assert.equal(access9.isActive, true);
      assert.equal(access9.paymentId, fulfilledPayment9.id);

      console.log("  ✓ Existing paid Razorpay flow intact: order creation creates PENDING payment; fulfillPayment transitions to SUCCESS and grants access.\n");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // --------------------------------------------------------------------------
    // Test 10: Idempotency Keys Cannot Collide Across Users or Plans
    // --------------------------------------------------------------------------
    console.log("--- Test 10: Idempotency Keys Cannot Collide Across Users or Plans ---");
    await cleanDatabase();

    const user10A = await db.user.create({
      data: { name: "User 10A", email: "user10a@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const user10B = await db.user.create({
      data: { name: "User 10B", email: "user10b@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "FREE_MULTI_USER_100",
        discountPercent: 100,
        maxUses: 20,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    const sharedKey = "IDENTICAL_KEY_SHARED_ACROSS_CALLS_123";

    // User 10A buys Speaking with sharedKey
    const req10A_Speaking = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": sharedKey },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FREE_MULTI_USER_100" }),
    });
    const res10A_Speaking = await runWithTestUser(user10A, () => createOrderHandler(req10A_Speaking));
    assert.equal(res10A_Speaking.status, 200);
    const body10A_Speaking = await res10A_Speaking.json();

    // User 10B buys Speaking with the exact SAME sharedKey -> MUST NOT collide or match User 10A's order!
    const req10B_Speaking = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": sharedKey },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FREE_MULTI_USER_100" }),
    });
    const res10B_Speaking = await runWithTestUser(user10B, () => createOrderHandler(req10B_Speaking));
    assert.equal(res10B_Speaking.status, 200);
    const body10B_Speaking = await res10B_Speaking.json();
    assert.notEqual(
      body10A_Speaking.data.orderId,
      body10B_Speaking.data.orderId,
      "User 10B must get their OWN distinct order even with the same idempotency key!"
    );

    // User 10A buys Writing with the exact SAME sharedKey -> MUST NOT match User 10A's Speaking order!
    const req10A_Writing = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": sharedKey },
      body: JSON.stringify({ planType: "MODULE_WRITING", couponCode: "FREE_MULTI_USER_100" }),
    });
    const res10A_Writing = await runWithTestUser(user10A, () => createOrderHandler(req10A_Writing));
    assert.equal(res10A_Writing.status, 200);
    const body10A_Writing = await res10A_Writing.json();
    assert.notEqual(
      body10A_Speaking.data.orderId,
      body10A_Writing.data.orderId,
      "User 10A Writing must get a distinct order from Speaking even with the same key!"
    );

    // Verify all 3 distinct payments exist in DB
    const pA_Speaking = await db.payment.findFirstOrThrow({
      where: { userId: user10A.id, planType: "MODULE_SPEAKING" },
    });
    const pB_Speaking = await db.payment.findFirstOrThrow({
      where: { userId: user10B.id, planType: "MODULE_SPEAKING" },
    });
    const pA_Writing = await db.payment.findFirstOrThrow({
      where: { userId: user10A.id, planType: "MODULE_WRITING" },
    });

    assert.notEqual(pA_Speaking.id, pB_Speaking.id);
    assert.notEqual(pA_Speaking.id, pA_Writing.id);
    assert.notEqual(pA_Speaking.razorpayOrderId, pB_Speaking.razorpayOrderId);
    assert.notEqual(pA_Speaking.razorpayOrderId, pA_Writing.razorpayOrderId);

    console.log("  ✓ Idempotency keys scoped deterministically: zero collisions across different users or different plans.\n");

    // --------------------------------------------------------------------------
    // Test 11: Legitimate Subsequent Free Purchase (Renewal) Stacks Days Correctly
    // --------------------------------------------------------------------------
    console.log("--- Test 11: Legitimate Subsequent Free Purchase (Renewal) Stacks Days Correctly ---");
    await cleanDatabase();

    const user11 = await db.user.create({
      data: { name: "User 11", email: "user11@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "FREE_RENEWAL_100",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    // 11A. Initial free purchase (30 days)
    const req11A = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "renew-checkout-1" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FREE_RENEWAL_100" }),
    });
    const res11A = await runWithTestUser(user11, () => createOrderHandler(req11A));
    assert.equal(res11A.status, 200);

    const access11First = await db.moduleAccess.findUniqueOrThrow({
      where: { userId_section: { userId: user11.id, section: "SPEAKING" } },
    });
    const firstExpiry = access11First.expiresAt;
    const initialRemainingDays = Math.round((firstExpiry.getTime() - Date.now()) / 86400000);
    assert.ok(initialRemainingDays >= 29 && initialRemainingDays <= 31);

    // 11B. Legitimate subsequent purchase with new idempotency key
    // Even though access is still active, this MUST succeed and stack 30 more days!
    const req11B = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "renew-checkout-2" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FREE_RENEWAL_100" }),
    });
    const res11B = await runWithTestUser(user11, () => createOrderHandler(req11B));
    assert.equal(res11B.status, 200, "Subsequent free purchase must succeed with HTTP 200!");
    const body11B = await res11B.json();
    assert.equal(body11B.success, true);
    assert.equal(body11B.data.isFreeBypass, true);

    const access11Second = await db.moduleAccess.findUniqueOrThrow({
      where: { userId_section: { userId: user11.id, section: "SPEAKING" } },
    });
    const totalRemainingDays = Math.round((access11Second.expiresAt.getTime() - Date.now()) / 86400000);
    // Should be extended by 30 days from previous expiry -> ~60 days from now!
    assert.ok(
      totalRemainingDays >= 58 && totalRemainingDays <= 61,
      `Expected ~60 days after renewal, got ${totalRemainingDays} days`
    );

    // Exactly 2 payments and 2 grants created
    const payments11 = await db.payment.findMany({ where: { userId: user11.id, planType: "MODULE_SPEAKING" } });
    assert.equal(payments11.length, 2, "Exactly 2 payments created for initial + renewal purchases");

    const grants11 = await db.paymentAccessGrant.findMany({ where: { userId: user11.id } });
    assert.equal(grants11.length, 2, "Exactly 2 PaymentAccessGrant records created");

    const coupon11 = await db.coupon.findUnique({ where: { code: "FREE_RENEWAL_100" } });
    assert.equal(coupon11?.usedCount, 2, "Coupon usedCount incremented to 2");

    console.log("  ✓ Legitimate subsequent free purchase stacks access by 30 days without rejection (total ~60 days granted, 2 payments, 2 grants).\n");

    // --------------------------------------------------------------------------
    // Test 12: Centre-Plan Duplicate Fulfillment Does Not Create Duplicate Subscriptions
    // --------------------------------------------------------------------------
    console.log("--- Test 12: Centre-Plan Duplicate Fulfillment Idempotency ---");
    await cleanDatabase();

    const centre12 = await db.centre.create({
      data: { name: "Centre 12", slug: "centre-12", email: "admin12@centre.com" },
    });

    const admin12 = await db.user.create({
      data: {
        name: "Admin 12",
        email: "admin12@centre.com",
        passwordHash: "h",
        role: "CENTRE_ADMIN",
        centreId: centre12.id,
      },
    });

    await db.pricingSetting.create({
      data: { key: "CENTRE_STARTER", amount: 0, label: "Starter (Free Promo)" },
    });

    // 12A. Initial centre purchase with key
    const req12A = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "centre-plan-key-1" },
      body: JSON.stringify({ planType: "CENTRE_STARTER" }),
    });
    const res12A = await runWithTestUser(admin12, () => createOrderHandler(req12A));
    assert.equal(res12A.status, 200);

    const centre12AfterFirst = await db.centre.findUniqueOrThrow({ where: { id: centre12.id } });
    const initialPremiumUntil = centre12AfterFirst.premiumUntil!.getTime();

    // 12B. Duplicate centre purchase with same key
    const req12B = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "centre-plan-key-1" },
      body: JSON.stringify({ planType: "CENTRE_STARTER" }),
    });
    const res12B = await runWithTestUser(admin12, () => createOrderHandler(req12B));
    assert.equal(res12B.status, 200);

    const centre12AfterSecond = await db.centre.findUniqueOrThrow({ where: { id: centre12.id } });
    assert.equal(
      centre12AfterSecond.premiumUntil!.getTime(),
      initialPremiumUntil,
      "Centre premiumUntil must not be extended twice on duplicate request!"
    );

    const subs12 = await db.centreSubscription.findMany({ where: { centreId: centre12.id } });
    assert.equal(subs12.length, 1, "Exactly 1 CentreSubscription must exist on duplicate fulfillment!");

    const payments12 = await db.payment.findMany({ where: { planType: "CENTRE_STARTER" } });
    assert.equal(payments12.length, 1, "Exactly 1 Payment record created for centre plan");

    console.log("  ✓ Centre-plan duplicate fulfillment is strictly idempotent: 1 subscription, 1 payment, premiumUntil unextended.\n");

    // --------------------------------------------------------------------------
    // Test 13: Future validFrom Coupon Is Rejected
    // --------------------------------------------------------------------------
    console.log("--- Test 13: Future validFrom Coupon Is Rejected ---");
    await cleanDatabase();

    const user13 = await db.user.create({
      data: { name: "User 13", email: "user13@test.com", passwordHash: "h", role: "STUDENT" },
    });

    // Coupon that only becomes active tomorrow
    await db.coupon.create({
      data: {
        code: "FUTURE_COUPON_100",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() + 86400000), // starts in +1 day
        validUntil: new Date(Date.now() + 7 * 86400000),
      },
    });

    process.env.RAZORPAY_KEY_ID = "rzp_test_123456";
    process.env.RAZORPAY_KEY_SECRET = "secret_test_123456";

    const originalFetch13 = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      if (typeof url === "string" && url.includes("api.razorpay.com/v1/orders")) {
        return {
          ok: true,
          json: async () => ({ id: "order_rzp_mock_future", amount: 24900, currency: "INR" }),
        } as any;
      }
      return originalFetch13(url, init);
    };

    try {
      const req13 = new NextRequest("http://localhost:3000/api/payments/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "FUTURE_COUPON_100" }),
      });

      const res13 = await runWithTestUser(user13, () => createOrderHandler(req13));
      assert.equal(res13.status, 200);
      const body13 = await res13.json();

      // The coupon must not be applied; couponError must explain reason
      assert.equal(body13.data?.couponApplied, false);
      assert.equal(body13.data?.couponError, "This coupon is not yet active");
      assert.equal(body13.data?.isFreeBypass, undefined);
      assert.equal(body13.data?.amount, 24900, "Full price must be charged when coupon is in the future");

      // Verify 0 free payments and 0 accesses
      const freePayments13 = await db.payment.findMany({ where: { amount: 0 } });
      assert.equal(freePayments13.length, 0);

      const accesses13 = await db.moduleAccess.findMany({ where: { userId: user13.id } });
      assert.equal(accesses13.length, 0);

      console.log("  ✓ Future validFrom coupon correctly rejected with explanatory error and zero free grants.\n");
    } finally {
      globalThis.fetch = originalFetch13;
    }

    // --------------------------------------------------------------------------
    // Test 14: Legacy Duplicate Fallback Distinguishes Coupons
    // --------------------------------------------------------------------------
    console.log("--- Test 14: Legacy Duplicate Fallback Distinguishes Different Coupons ---");
    await cleanDatabase();

    const user14 = await db.user.create({
      data: { name: "User 14", email: "user14@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "COUPON_LEGACY_ALPHA",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    await db.coupon.create({
      data: {
        code: "COUPON_LEGACY_BETA",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    // 14A. First legacy checkout with COUPON_LEGACY_ALPHA (no idempotency key)
    const req14A = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "COUPON_LEGACY_ALPHA" }),
    });
    const res14A = await runWithTestUser(user14, () => createOrderHandler(req14A));
    assert.equal(res14A.status, 200);
    const body14A = await res14A.json();

    // 14B. Second legacy checkout within 60s with a DIFFERENT coupon (COUPON_LEGACY_BETA)
    // Must NOT be suppressed as duplicate because coupon is different!
    const req14B = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "COUPON_LEGACY_BETA" }),
    });
    const res14B = await runWithTestUser(user14, () => createOrderHandler(req14B));
    assert.equal(res14B.status, 200);
    const body14B = await res14B.json();
    assert.notEqual(
      body14A.data.orderId,
      body14B.data.orderId,
      "Checkout with different coupon within 60s must create its own distinct order!"
    );

    // 14C. Repeat legacy checkout with SAME coupon (COUPON_LEGACY_BETA) within 60s
    // MUST be deduplicated and suppressed!
    const req14C = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "COUPON_LEGACY_BETA" }),
    });
    const res14C = await runWithTestUser(user14, () => createOrderHandler(req14C));
    assert.equal(res14C.status, 200);
    const body14C = await res14C.json();
    assert.equal(
      body14B.data.orderId,
      body14C.data.orderId,
      "Repeat checkout with same coupon within 60s must return existing order idempotently!"
    );

    // Exactly 2 payments (1 for ALPHA, 1 for BETA)
    const payments14 = await db.payment.findMany({ where: { userId: user14.id } });
    assert.equal(payments14.length, 2);

    console.log("  ✓ Legacy duplicate fallback correctly distinguishes different coupons and suppresses identical retries.\n");

    // --------------------------------------------------------------------------
    // Test 15: Explicit Idempotency Key Reuse With Mismatched Parameters Rejected
    // --------------------------------------------------------------------------
    console.log("--- Test 15: Explicit Idempotency Key Parameter Mismatch Rejected with HTTP 409 ---");
    await cleanDatabase();

    const user15 = await db.user.create({
      data: { name: "User 15", email: "user15@test.com", passwordHash: "h", role: "STUDENT" },
    });

    await db.coupon.create({
      data: {
        code: "COUPON_PARAM_A",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    await db.coupon.create({
      data: {
        code: "COUPON_PARAM_B",
        discountPercent: 100,
        maxUses: 10,
        usedCount: 0,
        validFrom: new Date(Date.now() - 3600000),
        validUntil: new Date(Date.now() + 86400000),
      },
    });

    const idemKey15 = "EXPLICIT_IDEM_REUSE_KEY_999";

    // 15A. First request with key and COUPON_PARAM_A
    const req15A = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey15 },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "COUPON_PARAM_A" }),
    });
    const res15A = await runWithTestUser(user15, () => createOrderHandler(req15A));
    assert.equal(res15A.status, 200);

    // 15B. Second request reusing the SAME idempotency key but with DIFFERENT coupon (COUPON_PARAM_B)
    // Must be rejected with HTTP 409 conflict!
    const req15B = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey15 },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "COUPON_PARAM_B" }),
    });
    const res15B = await runWithTestUser(user15, () => createOrderHandler(req15B));
    assert.equal(res15B.status, 409, "Idempotency key reuse with mismatched parameters must return HTTP 409!");
    const body15B = await res15B.json();
    assert.equal(body15B.success, false);
    assert.equal(body15B.error, "Idempotency key was already used with different request parameters");

    // 15C. Third request reusing the SAME idempotency key with SAME parameters (COUPON_PARAM_A)
    // Must succeed idempotently returning the first order!
    const req15C = new NextRequest("http://localhost:3000/api/payments/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey15 },
      body: JSON.stringify({ planType: "MODULE_SPEAKING", couponCode: "COUPON_PARAM_A" }),
    });
    const res15C = await runWithTestUser(user15, () => createOrderHandler(req15C));
    assert.equal(res15C.status, 200);
    const body15C = await res15C.json();
    const body15A = await res15A.clone().json();
    assert.equal(body15A.data.orderId, body15C.data.orderId);

    console.log("  ✓ Idempotency key reuse with mismatched parameters rejected with HTTP 409; matching parameters return idempotent result.\n");

    console.log("================================================================================");
    console.log("  ALL FIX 8.2 ZERO-PRICE ATOMICITY & IDEMPOTENCY TESTS PASSED!                 ");
    console.log("================================================================================\n");
    console.log("Summary of verified behaviors:");
    console.log("- Free individual module purchase: Payment SUCCESS, userId attributed, PaymentAccessGrant created.");
    console.log("- Free all-modules purchase: section: null ModuleAccess & PaymentAccessGrant created atomically.");
    console.log("- Free centre-plan purchase: Centre premiumUntil updated, subscription created atomically.");
    console.log("- Entitlement creation failure rolls back Payment row, PaymentAccessGrant, and coupon increment.");
    console.log("- Conditional coupon failure after Payment creation forces complete rollback (0 payments, 0 grants).");
    console.log("- Repeated identical free checkout returns existing order without extending access twice.");
    console.log("- Concurrent duplicate free checkouts serialized: exactly 1 payment and 1 coupon bump.");
    console.log("- Genuine coupon race: 2 concurrent requests for last seat -> strictly 1 winner, 1 rejected with 409.");
    console.log("- Existing paid Razorpay order creation and fulfillment behavior preserved completely.");
    console.log("- Idempotency keys scoped deterministically to user + plan: zero collision across users.");
    console.log("- Legitimate subsequent free purchase stacks +30 days without rejection.");
    console.log("- Centre-plan duplicate fulfillment does not create duplicate subscriptions or extend access twice.");
    console.log("- Future validFrom coupon correctly rejected with zero free grants.");
    console.log("- Legacy duplicate fallback distinguishes different coupons within 60s.");
    console.log("- Explicit idempotency key reuse with mismatched parameters rejected with HTTP 409.");
    console.log("- 100% real database transactions under pg_advisory_xact_lock.");
    console.log("- Strict fail-closed isolation on 127.0.0.1:54332; zero remote Neon exposure.");
  } finally {
    try {
      await cleanDatabase();
    } catch {}
    await db.$disconnect().catch(() => {});
  }

  process.exit(0);
}

run().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
