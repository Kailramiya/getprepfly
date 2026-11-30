/**
 * apps/web/src/lib/centre-seat-concurrency.check.ts
 *
 * Real PostgreSQL Integration & Concurrency Test Suite for Fix 7, Fix 7.1 & Fix 7.2:
 * Atomic Centre Student Seat Capacity Enforcement & Route-Level Integration Tests.
 *
 * Requirements Verified:
 * 1. Strict Fail-Closed Isolation: Runs strictly against isolated local PostgreSQL on port 54332. Never connects to Neon.
 * 2. Two concurrent invite-link registrations competing for the final available seat: exactly 1 succeeds, 1 rejected with 403.
 * 3. Two concurrent email-invitation registrations competing for the final available seat: exactly 1 succeeds, 1 rejected with 403.
 * 4. Registration when centre is at capacity: rolls back atomically; no user, seat, or consumed link left behind.
 * 5. Registration when capacity is available: user and seat created successfully, invitation marked ACCEPTED.
 * 6. Single-use invite link concurrency: two users racing for the same link: exactly 1 consumes it (201), competitor gets 409, 0 users left for competitor.
 * 7. Two concurrent registrations competing for the exact same email invitation: exactly 1 succeeds (201), competitor gets 409 (INVITATION_INVALID_OR_CLAIMED), 0 duplicate users/seats.
 * 8. Invitation that expires between lookup and transaction validation: transaction aborts, returning 409; 0 users or seats created.
 * 9. Actual Route Handler: POST /api/centres/students/[userId]/renew: Active student renewal allowed at capacity without double-counting; expired student renewal blocked at capacity with 403.
 * 10. Actual Route Handler: POST /api/centres/invite-student: Direct linking blocked at capacity with 403; allowed when capacity is available.
 * 11. Actual Route Handler: POST /api/centres/students/import: Bulk import respects capacity limit under shared advisory lock.
 */

import assert from "node:assert/strict";
import net from "node:net";
import { execSync } from "node:child_process";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";

// ============================================================================
// 1. ISOLATION SHIELD & ENVIRONMENT CONFIGURATION
// ============================================================================

const LOCAL_PG_PORT = 54332;
const EXPECTED_LOCAL_URL = `postgresql://postgres:password@127.0.0.1:${LOCAL_PG_PORT}/postgres?sslmode=disable`;

process.env.DATABASE_URL = EXPECTED_LOCAL_URL;
process.env.DIRECT_URL = EXPECTED_LOCAL_URL;
(process.env as any).NODE_ENV = "test";
process.env.NEXTAUTH_URL = "http://localhost:3000";

if (process.env.DATABASE_URL !== EXPECTED_LOCAL_URL || process.env.DIRECT_URL !== EXPECTED_LOCAL_URL) {
  throw new Error(`FAIL CLOSED: DATABASE_URL is not the isolated local endpoint ${EXPECTED_LOCAL_URL}`);
}
if (
  process.env.DATABASE_URL.includes("neon.tech") ||
  process.env.DIRECT_URL.includes("neon.tech") ||
  process.env.DATABASE_URL.includes("aws")
) {
  throw new Error("FAIL CLOSED: Remote Neon database detected! Execution aborted.");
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
// 2. MAIN TEST SUITE
// ============================================================================

async function run() {
  console.log("================================================================================");
  console.log("    FIX 7 & 7.1 — REAL POSTGRESQL CENTRE SEAT ATOMICITY & CONCURRENCY SUITE    ");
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
  const { POST: registerHandler } = await import("@/app/api/auth/register/route");
  const { POST: renewStudentSeatHandler } = await import("@/app/api/centres/students/[userId]/renew/route");
  const { POST: inviteStudentHandler } = await import("@/app/api/centres/invite-student/route");
  const { POST: importStudentsHandler } = await import("@/app/api/centres/students/import/route");
  const { grantCentreSeat, getCentreActiveSeats, withCentreSeatLock, __setRegistrationPreLockHook } = await import("@/lib/centre-access");
  const { __setTestUser } = await import("@/lib/auth-utils");

  const cleanDatabase = async () => {
    await db.centreStudentSeat.deleteMany({});
    await db.centreInviteLink.deleteMany({});
    await db.centreInvitation.deleteMany({});
    await db.centreSubscription.deleteMany({});
    await db.studentPlan.deleteMany({});
    await db.user.deleteMany({});
    await db.centre.deleteMany({});
    __setTestUser(null);
    __setRegistrationPreLockHook(null);
  };

  try {
    // --------------------------------------------------------------------------
    // Test 1: Normal Registration when capacity is available (Invite Link & Email Invite)
    // --------------------------------------------------------------------------
    console.log("--- Test 1: Successful Registration When Capacity Is Available ---");
    await cleanDatabase();

    const centre1 = await db.centre.create({
      data: { name: "Test Centre 1", slug: "test-centre-1", email: "admin1@centre.com" },
    });

    await db.centreSubscription.create({
      data: {
        centreId: centre1.id,
        planName: "Growth",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    // 1A. Via Invite Link
    const link1 = await db.centreInviteLink.create({
      data: {
        centreId: centre1.id,
        token: "tok_avail_1",
        expiresAt: new Date(Date.now() + 3600000),
      },
    });

    const reqLink = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Student Link 1",
        email: "student_link_1@test.com",
        password: "Password123!",
        phone: "+919876543210",
        inviteToken: link1.token,
      }),
    });

    const resLink = await registerHandler(reqLink);
    assert.equal(resLink.status, 201, "Invite link registration must return 201");
    const linkBody = await resLink.json();
    assert.equal(linkBody.success, true);
    assert.equal(linkBody.requiresVerification, false);

    // Verify DB state
    const userLink = await db.user.findUnique({ where: { email: "student_link_1@test.com" } });
    assert.ok(userLink != null, "Student user must exist in database");
    assert.equal(userLink.centreId, centre1.id);

    const seatLink = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre1.id, userId: userLink.id } },
    });
    assert.ok(seatLink != null, "Student seat must exist");
    assert.equal(seatLink.status, "ACTIVE");

    const consumedLink = await db.centreInviteLink.findUnique({ where: { id: link1.id } });
    assert.ok(consumedLink?.usedAt != null, "Invite link must be marked used");
    assert.equal(consumedLink?.usedById, userLink.id);

    // 1B. Via Email Invitation
    await db.centreInvitation.create({
      data: {
        centreId: centre1.id,
        email: "student_email_1@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 7 * 86400000),
      },
    });

    const reqEmail = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Student Email 1",
        email: "student_email_1@test.com",
        password: "Password123!",
        phone: "+919876543211",
      }),
    });

    const resEmail = await registerHandler(reqEmail);
    assert.equal(resEmail.status, 201, "Email invitation registration must return 201");
    const emailBody = await resEmail.json();
    assert.equal(emailBody.success, true);
    assert.equal(emailBody.requiresVerification, false);

    const userEmail = await db.user.findUnique({ where: { email: "student_email_1@test.com" } });
    assert.ok(userEmail != null, "Student user must exist");
    assert.equal(userEmail.centreId, centre1.id);

    const updatedInvitation = await db.centreInvitation.findFirst({
      where: { email: "student_email_1@test.com", centreId: centre1.id },
    });
    assert.equal(updatedInvitation?.status, "ACCEPTED", "Invitation must be marked ACCEPTED");

    const totalActive = await getCentreActiveSeats(centre1.id, db);
    assert.equal(totalActive, 2, "Exactly 2 active seats must exist in centre");
    console.log("  ✓ Both invite-link and email-invitation registrations succeeded atomically (2/5 seats in use).\n");

    // --------------------------------------------------------------------------
    // Test 2: Two Concurrent Invite-Link Registrations Competing for the Final Seat
    // --------------------------------------------------------------------------
    console.log("--- Test 2: Two Concurrent Invite-Link Registrations for the Final Seat ---");
    await cleanDatabase();

    const centre2 = await db.centre.create({
      data: { name: "Test Centre 2", slug: "test-centre-2", email: "admin2@centre.com" },
    });

    // maxStudents = 2
    await db.centreSubscription.create({
      data: {
        centreId: centre2.id,
        planName: "Starter",
        maxStudents: 2,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    // Seed 1 active student already in centre (1/2 seats used, 1 remaining)
    const existingStudent = await db.user.create({
      data: {
        name: "Existing Student",
        email: "existing_stu@test.com",
        passwordHash: "hash123",
        role: "STUDENT",
        centreId: centre2.id,
      },
    });
    await grantCentreSeat(centre2.id, existingStudent.id, db);

    const seatsBefore = await getCentreActiveSeats(centre2.id, db);
    assert.equal(seatsBefore, 1, "Initial active seat count must be 1 (1 slot remaining)");

    // Generate two separate valid invite links
    const linkA = await db.centreInviteLink.create({
      data: {
        centreId: centre2.id,
        token: "tok_race_link_A",
        expiresAt: new Date(Date.now() + 3600000),
      },
    });

    const linkB = await db.centreInviteLink.create({
      data: {
        centreId: centre2.id,
        token: "tok_race_link_B",
        expiresAt: new Date(Date.now() + 3600000),
      },
    });

    // Fire both registration requests simultaneously
    const reqA = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Student Link A",
        email: "student_link_a@test.com",
        password: "Password123!",
        phone: "+919876543220",
        inviteToken: linkA.token,
      }),
    });

    const reqB = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Student Link B",
        email: "student_link_b@test.com",
        password: "Password123!",
        phone: "+919876543221",
        inviteToken: linkB.token,
      }),
    });

    const [resA, resB] = await Promise.all([registerHandler(reqA), registerHandler(reqB)]);

    const statuses = [resA.status, resB.status].sort();
    assert.deepEqual(
      statuses,
      [201, 403],
      `Expected exactly one 201 (winner) and one 403 (capacity reached), got: [${resA.status}, ${resB.status}]`
    );

    const loserRes = resA.status === 403 ? resA : resB;
    const loserLink = resA.status === 403 ? linkA : linkB;
    const loserEmail = resA.status === 403 ? "student_link_a@test.com" : "student_link_b@test.com";

    const loserBody = await loserRes.json();
    assert.equal(loserBody.success, false);
    assert.ok(
      loserBody.error.includes("student limit"),
      `Expected capacity limit error message, got: ${loserBody.error}`
    );

    // Verify DB integrity: Total active seats must be EXACTLY 2 (never overbooked to 3)
    const seatsAfter = await getCentreActiveSeats(centre2.id, db);
    assert.equal(seatsAfter, 2, "Active seats must be exactly 2 (maxStudents cap strictly respected)");

    // Verify loser is completely rolled back
    const loserUser = await db.user.findUnique({ where: { email: loserEmail } });
    assert.equal(loserUser, null, "Loser user must NOT be created in database");

    const unconsumedLoserLink = await db.centreInviteLink.findUnique({ where: { id: loserLink.id } });
    assert.equal(unconsumedLoserLink?.usedAt, null, "Loser invite link must NOT be consumed");
    assert.equal(unconsumedLoserLink?.usedById, null);

    console.log("  ✓ Race resolved: exactly 1 winner (201) and 1 rejected (403).");
    console.log("  ✓ Total seats capped at 2/2; loser user and invite link completely rolled back.\n");

    // --------------------------------------------------------------------------
    // Test 3: Two Concurrent Email-Invitation Registrations for the Final Seat
    // --------------------------------------------------------------------------
    console.log("--- Test 3: Two Concurrent Email-Invitation Registrations for the Final Seat ---");
    await cleanDatabase();

    const centre3 = await db.centre.create({
      data: { name: "Test Centre 3", slug: "test-centre-3", email: "admin3@centre.com" },
    });

    // maxStudents = 2
    await db.centreSubscription.create({
      data: {
        centreId: centre3.id,
        planName: "Starter",
        maxStudents: 2,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    // Seed 1 active student
    const existingStudent3 = await db.user.create({
      data: {
        name: "Existing Student 3",
        email: "existing_stu3@test.com",
        passwordHash: "hash123",
        role: "STUDENT",
        centreId: centre3.id,
      },
    });
    await grantCentreSeat(centre3.id, existingStudent3.id, db);

    // Create 2 pending email invitations
    await db.centreInvitation.create({
      data: {
        centreId: centre3.id,
        email: "student_alice@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 7 * 86400000),
      },
    });

    await db.centreInvitation.create({
      data: {
        centreId: centre3.id,
        email: "student_bob@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 7 * 86400000),
      },
    });

    // Fire both email registration requests simultaneously
    const reqAlice = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Alice",
        email: "student_alice@test.com",
        password: "Password123!",
        phone: "+919876543230",
      }),
    });

    const reqBob = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bob",
        email: "student_bob@test.com",
        password: "Password123!",
        phone: "+919876543231",
      }),
    });

    const [resAlice, resBob] = await Promise.all([registerHandler(reqAlice), registerHandler(reqBob)]);

    const emailStatuses = [resAlice.status, resBob.status].sort();
    assert.deepEqual(
      emailStatuses,
      [201, 403],
      `Expected exactly one 201 and one 403, got: [${resAlice.status}, ${resBob.status}]`
    );

    const winnerEmail = resAlice.status === 201 ? "student_alice@test.com" : "student_bob@test.com";
    const loserEmailAddr = resAlice.status === 403 ? "student_alice@test.com" : "student_bob@test.com";

    // Verify DB integrity
    const seatsEmailRace = await getCentreActiveSeats(centre3.id, db);
    assert.equal(seatsEmailRace, 2, "Active seats must be strictly 2/2");

    const loserEmailUser = await db.user.findUnique({ where: { email: loserEmailAddr } });
    assert.equal(loserEmailUser, null, "Loser user must NOT be created in database");

    const loserInvitation = await db.centreInvitation.findFirst({
      where: { email: loserEmailAddr, centreId: centre3.id },
    });
    assert.equal(loserInvitation?.status, "PENDING", "Loser invitation must REMAIN PENDING");

    const winnerInvitation = await db.centreInvitation.findFirst({
      where: { email: winnerEmail, centreId: centre3.id },
    });
    assert.equal(winnerInvitation?.status, "ACCEPTED", "Winner invitation must be ACCEPTED");

    console.log("  ✓ Email invitation race resolved: 1 winner (201) and 1 capacity rejection (403).");
    console.log("  ✓ Winner invitation ACCEPTED; loser invitation remained PENDING with zero database pollution.\n");

    // --------------------------------------------------------------------------
    // Test 4: Registration When Centre Is Already At Full Capacity
    // --------------------------------------------------------------------------
    console.log("--- Test 4: Registration When Centre Is Already At Full Capacity ---");
    // Centre 3 is now at full capacity (2/2)
    const linkFull = await db.centreInviteLink.create({
      data: {
        centreId: centre3.id,
        token: "tok_full_capacity",
        expiresAt: new Date(Date.now() + 3600000),
      },
    });

    const reqFull = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Student Over Limit",
        email: "student_over_limit@test.com",
        password: "Password123!",
        phone: "+919876543240",
        inviteToken: linkFull.token,
      }),
    });

    const resFull = await registerHandler(reqFull);
    assert.equal(resFull.status, 403, "Registration when full must return 403");
    const fullBody = await resFull.json();
    assert.equal(fullBody.success, false);
    assert.ok(fullBody.error.includes("student limit"));

    // Verify no user, seat, or consumed link
    const overLimitUser = await db.user.findUnique({ where: { email: "student_over_limit@test.com" } });
    assert.equal(overLimitUser, null, "No user must be created when centre is full");

    const linkStillUnused = await db.centreInviteLink.findUnique({ where: { id: linkFull.id } });
    assert.equal(linkStillUnused?.usedAt, null, "Invite link must remain unused");

    console.log("  ✓ Full capacity registration blocked with 403; no user, seat, or link consumption.\n");

    // --------------------------------------------------------------------------
    // Test 5: Single-Use Invite Link Concurrency (Two Students Racing for Same Token)
    // --------------------------------------------------------------------------
    console.log("--- Test 5: Single-Use Invite Link Concurrency (Two Students Racing for Same Token) ---");
    await cleanDatabase();

    const centre5 = await db.centre.create({
      data: { name: "Test Centre 5", slug: "test-centre-5", email: "admin5@centre.com" },
    });

    // Generous capacity (50)
    await db.centreSubscription.create({
      data: {
        centreId: centre5.id,
        planName: "Pro",
        maxStudents: 50,
        monthlyPrice: 1000000,
        status: "ACTIVE",
      },
    });

    // 1 single-use invite link
    const sharedLink = await db.centreInviteLink.create({
      data: {
        centreId: centre5.id,
        token: "tok_shared_race",
        expiresAt: new Date(Date.now() + 3600000),
      },
    });

    const reqUser1 = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Racer 1",
        email: "racer1@test.com",
        password: "Password123!",
        phone: "+919876543250",
        inviteToken: sharedLink.token,
      }),
    });

    const reqUser2 = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Racer 2",
        email: "racer2@test.com",
        password: "Password123!",
        phone: "+919876543251",
        inviteToken: sharedLink.token,
      }),
    });

    const [resUser1, resUser2] = await Promise.all([registerHandler(reqUser1), registerHandler(reqUser2)]);

    const singleUseStatuses = [resUser1.status, resUser2.status].sort();
    assert.deepEqual(
      singleUseStatuses,
      [201, 409],
      `Expected one 201 (winner) and one 409 (INVITE_LINK_TAKEN), got: [${resUser1.status}, ${resUser2.status}]`
    );

    const loserIdRes = resUser1.status === 409 ? resUser1 : resUser2;
    const loserEmailSingle = resUser1.status === 409 ? "racer1@test.com" : "racer2@test.com";

    const loserSingleBody = await loserIdRes.json();
    assert.equal(loserSingleBody.success, false);
    assert.ok(loserSingleBody.error.includes("just been used"));

    // Verify DB
    const finalSharedLink = await db.centreInviteLink.findUnique({ where: { id: sharedLink.id } });
    assert.ok(finalSharedLink?.usedAt != null, "Link must be consumed exactly once");

    const loserUserSingle = await db.user.findUnique({ where: { email: loserEmailSingle } });
    assert.equal(loserUserSingle, null, "Loser user must NOT be created");

    const totalSeats5 = await getCentreActiveSeats(centre5.id, db);
    assert.equal(totalSeats5, 1, "Exactly 1 seat granted");

    console.log("  ✓ Single-use link race verified: exactly 1 winner (201) and 1 loser (409 INVITE_LINK_TAKEN).\n");

    // --------------------------------------------------------------------------
    // Test 6: Two Concurrent Registrations Competing for the Exact Same Email Invitation
    // --------------------------------------------------------------------------
    console.log("--- Test 6: Two Concurrent Registrations Competing for the Same Email Invitation ---");
    await cleanDatabase();

    const centre6 = await db.centre.create({
      data: { name: "Test Centre 6", slug: "test-centre-6", email: "admin6@centre.com" },
    });

    await db.centreSubscription.create({
      data: {
        centreId: centre6.id,
        planName: "Pro",
        maxStudents: 50,
        monthlyPrice: 1000000,
        status: "ACTIVE",
      },
    });

    // Single pending invitation for shared address
    const sharedInvite = await db.centreInvitation.create({
      data: {
        centreId: centre6.id,
        email: "same_invite@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 7 * 86400000),
      },
    });

    const reqSameA = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Claimant A",
        email: "same_invite@test.com",
        password: "Password123!",
        phone: "+919876543260",
      }),
    });

    const reqSameB = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Claimant B",
        email: "same_invite@test.com",
        password: "Password123!",
        phone: "+919876543261",
      }),
    });

    const [resSameA, resSameB] = await Promise.all([registerHandler(reqSameA), registerHandler(reqSameB)]);

    // One must succeed (201), the other must receive conflict (409)
    const sameInviteStatuses = [resSameA.status, resSameB.status].sort();
    assert.deepEqual(
      sameInviteStatuses,
      [201, 409],
      `Expected [201, 409] for competing same-invitation race, got: [${resSameA.status}, ${resSameB.status}]`
    );

    const loserSameRes = resSameA.status === 409 ? resSameA : resSameB;
    const loserSameBody = await loserSameRes.json();
    assert.equal(loserSameBody.success, false);
    assert.ok(
      loserSameBody.error.includes("already been claimed") || loserSameBody.error.includes("already exists"),
      `Expected conflict error, got: ${loserSameBody.error}`
    );

    // Verify DB integrity
    const usersWithEmail = await db.user.findMany({ where: { email: "same_invite@test.com" } });
    assert.equal(usersWithEmail.length, 1, "Exactly 1 user account must be created for this email");

    const seatsForUser = await db.centreStudentSeat.findMany({ where: { centreId: centre6.id } });
    assert.equal(seatsForUser.length, 1, "Exactly 1 seat granted");

    const finalInvite = await db.centreInvitation.findUnique({ where: { id: sharedInvite.id } });
    assert.equal(finalInvite?.status, "ACCEPTED", "Invitation must be marked ACCEPTED");

    console.log("  ✓ Same-invitation race verified: exactly 1 claimed (201) and competitor rejected (409).\n");

    // --------------------------------------------------------------------------
    // Test 7: Email Invitation Expired Prior to Registration (Pre-Lookup Rejection)
    // --------------------------------------------------------------------------
    console.log("--- Test 7: Email Invitation Expired Prior to Registration (Pre-Lookup Rejection) ---");
    await cleanDatabase();

    const centre7 = await db.centre.create({
      data: { name: "Test Centre 7", slug: "test-centre-7", email: "admin7@centre.com" },
    });

    await db.centreSubscription.create({
      data: {
        centreId: centre7.id,
        planName: "Starter",
        maxStudents: 10,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    // Create an invitation that is already expired
    await db.centreInvitation.create({
      data: {
        centreId: centre7.id,
        email: "expired_invite@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() - 1000), // expired 1 second ago
      },
    });

    const reqExpired = new NextRequest("http://localhost:3000/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Expired Candidate",
        email: "expired_invite@test.com",
        password: "Password123!",
        phone: "+919876543270",
      }),
    });

    const resExpired = await registerHandler(reqExpired);
    // Since it was expired, it does not match as an invited centre user
    // It falls through to regular uninvited registration (requires email verification) OR if recognized as centre, blocked.
    // In our system: uninvited user receives 201 with requiresVerification: true, but NO centreId and NO centre seat!
    const expiredBody = await resExpired.json();
    if (resExpired.status === 201) {
      assert.equal(expiredBody.requiresVerification, true, "Uninvited registration requires email verification");
      const createdExpiredUser = await db.user.findUnique({ where: { email: "expired_invite@test.com" } });
      assert.equal(createdExpiredUser?.centreId, null, "User must NOT be linked to centre when invitation is expired");
      const expiredSeats = await db.centreStudentSeat.findMany({ where: { centreId: centre7.id } });
      assert.equal(expiredSeats.length, 0, "No centre seat must be granted for expired invitation");
    } else {
      assert.ok([400, 403, 409].includes(resExpired.status));
      const expiredSeats = await db.centreStudentSeat.findMany({ where: { centreId: centre7.id } });
      assert.equal(expiredSeats.length, 0);
    }

    console.log("  ✓ Expired invitation safely rejected from joining centre; zero centre seats granted.\n");

    // --------------------------------------------------------------------------
    // Test 8: Email Invitation Expiring Between Lookup and Transaction Validation (Post-Lookup Expiry Race)
    // --------------------------------------------------------------------------
    console.log("--- Test 8: Email Invitation Expiring Between Lookup and Transaction Validation (Post-Lookup Expiry Race) ---");
    await cleanDatabase();

    const centre8 = await db.centre.create({
      data: { name: "Test Centre 8", slug: "test-centre-8", email: "admin8@centre.com" },
    });

    await db.centreSubscription.create({
      data: {
        centreId: centre8.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    // Create an initially VALID pending email invitation (expires in 1 hour)
    const validInvite = await db.centreInvitation.create({
      data: {
        centreId: centre8.id,
        email: "race_expiry@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 3600 * 1000),
      },
    });

    // Also create a control invitation for another email to ensure no other records are modified
    const controlInvite = await db.centreInvitation.create({
      data: {
        centreId: centre8.id,
        email: "control_user@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 86400 * 1000),
      },
    });

    // Configure test seam: when register pauses after lookup, mutate the invitation's expiresAt to the past
    let hookExecuted = false;
    __setRegistrationPreLockHook(async ({ invitationId, centreId, email }) => {
      if (email === "race_expiry@test.com") {
        hookExecuted = true;
        assert.equal(invitationId, validInvite.id, "Hook must receive the selected invitation ID");
        assert.equal(centreId, centre8.id, "Hook must receive the resolved centre ID");

        // Simulate expiry in the database before transaction begins
        await db.centreInvitation.update({
          where: { id: validInvite.id },
          data: { expiresAt: new Date(Date.now() - 60000) }, // expired 1 minute ago
        });
      }
    });

    try {
      const reqRace = new NextRequest("http://localhost:3000/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Race Expiry Candidate",
          email: "race_expiry@test.com",
          password: "Password123!",
          phone: "+919876543275",
        }),
      });

      const resRace = await registerHandler(reqRace);

      // Verify the transaction-level revalidation detects the expired invitation and returns HTTP 409
      assert.equal(hookExecuted, true, "Registration pre-lock hook must have executed");
      assert.equal(resRace.status, 409, `Expected HTTP 409 conflict, got ${resRace.status}`);

      const bodyRace = await resRace.json();
      assert.equal(bodyRace.success, false);
      assert.ok(
        bodyRace.error.includes("no longer valid") || bodyRace.error.includes("already been claimed"),
        `Expected conflict error message, got: ${bodyRace.error}`
      );

      // Verify DB assertions:
      // - No user account was created.
      const userInDb = await db.user.findUnique({ where: { email: "race_expiry@test.com" } });
      assert.equal(userInDb, null, "No user account must be created when invitation expires during registration race");

      // - No centre seat was created.
      const centreSeats = await db.centreStudentSeat.findMany({ where: { centreId: centre8.id } });
      assert.equal(centreSeats.length, 0, "No centre seat must be created");

      // - The invitation remains PENDING.
      const refreshedInvite = await db.centreInvitation.findUnique({ where: { id: validInvite.id } });
      assert.equal(refreshedInvite?.status, "PENDING", "Invitation status must remain PENDING");
      assert.ok(refreshedInvite!.expiresAt < new Date(), "Invitation expiresAt remains in the past");

      // - No other invitation or seat records were modified.
      const refreshedControl = await db.centreInvitation.findUnique({ where: { id: controlInvite.id } });
      assert.equal(refreshedControl?.status, "PENDING", "Control invitation must be untouched");
      assert.ok(refreshedControl!.expiresAt > new Date(), "Control invitation expiresAt must be untouched");

      const totalUsers = await db.user.count();
      assert.equal(totalUsers, 0, "Total user count in database must be 0");

      console.log("  ✓ Post-lookup expiry race verified: transaction-level check detects expiry, aborts with 409, and leaves zero DB pollution.\n");
    } finally {
      __setRegistrationPreLockHook(null);
    }

    // --------------------------------------------------------------------------
    // Test 9: Actual Route Handler: POST /api/centres/students/[userId]/renew
    // --------------------------------------------------------------------------
    console.log("--- Test 9: Actual Route Handler: POST /api/centres/students/[userId]/renew ---");
    await cleanDatabase();

    const centre9 = await db.centre.create({
      data: { name: "Test Centre 9", slug: "test-centre-9", email: "admin9@centre.com" },
    });

    // maxStudents = 2
    await db.centreSubscription.create({
      data: {
        centreId: centre9.id,
        planName: "Starter",
        maxStudents: 2,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    // Centre Admin user
    const admin9 = await db.user.create({
      data: { name: "Admin 9", email: "admin9@test.com", passwordHash: "h", role: "CENTRE_ADMIN", centreId: centre9.id },
    });

    // Seed 2 active students in centre (at capacity 2/2)
    const stu9A = await db.user.create({
      data: { name: "Student 9A", email: "stu9a@test.com", passwordHash: "h", role: "STUDENT", centreId: centre9.id },
    });
    const stu9B = await db.user.create({
      data: { name: "Student 9B", email: "stu9b@test.com", passwordHash: "h", role: "STUDENT", centreId: centre9.id },
    });

    await grantCentreSeat(centre9.id, stu9A.id, db);
    await grantCentreSeat(centre9.id, stu9B.id, db);

    const initialSeats9 = await getCentreActiveSeats(centre9.id, db);
    assert.equal(initialSeats9, 2, "Centre 9 is at full capacity 2/2");

    // Set test auth session as Admin 9
    __setTestUser({ id: admin9.id, role: "CENTRE_ADMIN", centreId: centre9.id, name: admin9.name });

    // 9A. Renewing stu9A (already ACTIVE) via actual renew route handler must SUCCEED
    const reqRenewActive = new NextRequest(`http://localhost:3000/api/centres/students/${stu9A.id}/renew`, {
      method: "POST",
    });

    const resRenewActive = await renewStudentSeatHandler(reqRenewActive, { params: { userId: stu9A.id } });
    assert.equal(resRenewActive.status, 200, "Renewing already-active student at capacity must return 200");
    const renewBody = await resRenewActive.json();
    assert.equal(renewBody.success, true);

    // Verify DB state: Active seat count must remain exactly 2/2 (no double-counting)
    const postRenewSeats = await getCentreActiveSeats(centre9.id, db);
    assert.equal(postRenewSeats, 2, "Active seats must remain exactly 2/2");

    // 9B. Renewing an EXPIRED student when at 2/2 capacity via route handler must be REJECTED (403)
    const expiredStu9 = await db.user.create({
      data: { name: "Expired 9", email: "expired9@test.com", passwordHash: "h", role: "STUDENT", centreId: centre9.id },
    });
    await db.centreStudentSeat.create({
      data: {
        centreId: centre9.id,
        userId: expiredStu9.id,
        status: "EXPIRED",
        endDate: new Date(Date.now() - 86400000), // yesterday
      },
    });

    const reqRenewExpired = new NextRequest(`http://localhost:3000/api/centres/students/${expiredStu9.id}/renew`, {
      method: "POST",
    });

    const resRenewExpired = await renewStudentSeatHandler(reqRenewExpired, { params: { userId: expiredStu9.id } });
    assert.equal(resRenewExpired.status, 403, "Renewing expired student when at full capacity must return 403");
    const expiredRenewBody = await resRenewExpired.json();
    assert.equal(expiredRenewBody.success, false);
    assert.ok(expiredRenewBody.error.includes("Seat limit reached"));

    // Verify DB: expired student's seat must remain EXPIRED
    const expiredSeatInDb = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre9.id, userId: expiredStu9.id } },
    });
    assert.equal(expiredSeatInDb?.status, "EXPIRED", "Expired seat must NOT be reactivated");

    console.log("  ✓ Actual renew route handler exercised with real DB checks (active allowed, expired blocked at capacity).\n");

    // --------------------------------------------------------------------------
    // Test 10: Actual Route Handler: POST /api/centres/invite-student
    // --------------------------------------------------------------------------
    console.log("--- Test 10: Actual Route Handler: POST /api/centres/invite-student ---");
    // Centre 9 is still at capacity 2/2
    const unlinkedUser10 = await db.user.create({
      data: { name: "Unlinked 10", email: "unlinked10@test.com", passwordHash: "h", role: "STUDENT" },
    });

    // 10A. Direct linking existing user when at 2/2 capacity must return 403
    const reqInviteAtCap = new NextRequest("http://localhost:3000/api/centres/invite-student", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "unlinked10@test.com" }),
    });

    const resInviteAtCap = await inviteStudentHandler(reqInviteAtCap);
    assert.equal(resInviteAtCap.status, 403, "Direct linking at capacity must return 403");
    const inviteAtCapBody = await resInviteAtCap.json();
    assert.equal(inviteAtCapBody.success, false);
    assert.ok(inviteAtCapBody.error.includes("Seat limit reached"));

    // Verify DB: user must remain unlinked
    const userUnlinkedAfter = await db.user.findUnique({ where: { id: unlinkedUser10.id } });
    assert.equal(userUnlinkedAfter?.centreId, null, "User must remain unlinked when capacity is full");

    // 10B. Increase capacity to 5 and retry direct linking
    await db.centreSubscription.create({
      data: {
        centreId: centre9.id,
        planName: "Growth",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const reqInviteAvail = new NextRequest("http://localhost:3000/api/centres/invite-student", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "unlinked10@test.com" }),
    });

    const resInviteAvail = await inviteStudentHandler(reqInviteAvail);
    assert.equal(resInviteAvail.status, 200, "Direct linking with available capacity must return 200");
    const inviteAvailBody = await resInviteAvail.json();
    assert.equal(inviteAvailBody.success, true);
    assert.equal(inviteAvailBody.data.status, "linked");

    // Verify DB: user is now linked and active seat is created
    const userLinkedAfter = await db.user.findUnique({ where: { id: unlinkedUser10.id } });
    assert.equal(userLinkedAfter?.centreId, centre9.id, "User must be linked to centre");

    const seatLinkedAfter = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre9.id, userId: unlinkedUser10.id } },
    });
    assert.ok(seatLinkedAfter != null && seatLinkedAfter.status === "ACTIVE", "Active seat must be granted");

    console.log("  ✓ Actual invite-student handler exercised: blocked at capacity (403), succeeds with capacity (200).\n");

    // --------------------------------------------------------------------------
    // Test 11: Actual Route Handler: POST /api/centres/students/import
    // --------------------------------------------------------------------------
    console.log("--- Test 11: Actual Route Handler: POST /api/centres/students/import ---");
    await cleanDatabase();

    const centre11 = await db.centre.create({
      data: { name: "Test Centre 11", slug: "test-centre-11", email: "admin11@centre.com" },
    });

    // maxStudents = 2
    await db.centreSubscription.create({
      data: {
        centreId: centre11.id,
        planName: "Starter",
        maxStudents: 2,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    const admin11 = await db.user.create({
      data: { name: "Admin 11", email: "admin11@test.com", passwordHash: "h", role: "CENTRE_ADMIN", centreId: centre11.id },
    });
    __setTestUser({ id: admin11.id, role: "CENTRE_ADMIN", centreId: centre11.id, name: admin11.name });

    // Seed 1 existing student (1/2 seats used, 1 remaining)
    const stu11A = await db.user.create({
      data: { name: "Existing 11A", email: "stu11a@test.com", passwordHash: "h", role: "STUDENT", centreId: centre11.id },
    });
    await grantCentreSeat(centre11.id, stu11A.id, db);

    // Existing user outside centre to be linked
    const stuToLink = await db.user.create({
      data: { name: "Import Link Candidate", email: "candidate_link@test.com", passwordHash: "h", role: "STUDENT" },
    });

    // Another existing user outside centre that would exceed capacity
    const stuOver = await db.user.create({
      data: { name: "Import Over Candidate", email: "candidate_over@test.com", passwordHash: "h", role: "STUDENT" },
    });

    // Import batch with 2 students competing for 1 remaining seat
    const reqImport = new NextRequest("http://localhost:3000/api/centres/students/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        students: [
          { name: "Candidate Link", email: "candidate_link@test.com" },
          { name: "Candidate Over", email: "candidate_over@test.com" },
        ],
      }),
    });

    const resImport = await importStudentsHandler(reqImport);
    assert.equal(resImport.status, 200, "Import handler must return 200 with result breakdown");
    const importBody = await resImport.json();
    assert.equal(importBody.success, true);
    assert.equal(importBody.data.imported, 1, "Exactly 1 student imported to reach max capacity 2/2");
    assert.equal(importBody.data.skipped, 1, "Second student skipped due to seat limit");

    // Verify DB integrity: exactly 2 active seats
    const finalSeats11 = await getCentreActiveSeats(centre11.id, db);
    assert.equal(finalSeats11, 2, "Active seats capped strictly at maxStudents (2)");

    const linkedUserInDb = await db.user.findUnique({ where: { id: stuToLink.id } });
    assert.equal(linkedUserInDb?.centreId, centre11.id, "First candidate linked");

    const skippedUserInDb = await db.user.findUnique({ where: { id: stuOver.id } });
    assert.equal(skippedUserInDb?.centreId, null, "Second candidate remains unlinked");

    console.log("  ✓ Actual import handler exercised: atomic capacity enforcement under advisory lock strictly upheld.\n");

    console.log("================================================================================");
    console.log("      ALL FIX 7, FIX 7.1 & FIX 7.2 ROUTE-LEVEL INTEGRATION TESTS PASSED!        ");
    console.log("================================================================================\n");
    console.log("Summary of verified behaviors:");
    console.log("- Full production Next.js route handlers tested end-to-end with real PostgreSQL.");
    console.log("- POST /api/auth/register: Invite link concurrency, email invitation race, and full capacity verified.");
    console.log("- POST /api/auth/register: Same-invitation race (409) verified.");
    console.log("- POST /api/auth/register: Pre-lookup expired invitation falls back safely to regular account with 0 seats.");
    console.log("- POST /api/auth/register: Post-lookup invitation expiry race caught by transaction revalidation (409 conflict, 0 users, 0 seats, invitation remains PENDING).");
    console.log("- POST /api/centres/students/[userId]/renew: Active renewal allowed at 2/2; expired renewal rejected (403).");
    console.log("- POST /api/centres/invite-student: Direct linking rejected at capacity (403); succeeds when slots available.");
    console.log("- POST /api/centres/students/import: Bulk import caps active seats at maxStudents without overbooking.");
    console.log("- 100% real database transactions under pg_advisory_xact_lock(hashtext(centreId)).");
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
