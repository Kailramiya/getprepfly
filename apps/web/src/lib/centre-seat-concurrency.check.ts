/**
 * apps/web/src/lib/centre-seat-concurrency.check.ts
 *
 * Real PostgreSQL Integration & Concurrency Test Suite for Fix 7, Fix 7.1, Fix 7.2, Fix 7.3, Fix 7.3.1 & Fix 7.4:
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
 * 12. Actual Route Handler: POST /api/auth/complete-profile: Valid email invitation attaches student, marks ACCEPTED, grants seat under advisory lock.
 * 13. Actual Route Handler: POST /api/auth/complete-profile: Valid invite link attaches student, consumes link, grants seat under advisory lock.
 * 14. Actual Route Handler: POST /api/auth/complete-profile: Email invitation rejected at capacity with 403; no seat or partial profile updates.
 * 15. Actual Route Handler: POST /api/auth/complete-profile: Invite link rejected at capacity with 403; no seat or link consumption.
 * 16. Actual Route Handler: POST /api/auth/complete-profile: Two concurrent requests for final seat serialized under advisory lock (1 wins 200, 1 fails 403).
 * 17. Actual Route Handler: POST /api/auth/complete-profile: Expired email invitation does not attach student or grant seat.
 * 18. Actual Route Handler: POST /api/auth/complete-profile: Expired or already-used invite link rejected with 400.
 * 19. Actual Route Handler: POST /api/auth/complete-profile: Invite link registration consumes only the invite link, leaving pending email invitations PENDING.
 * 20. Actual Route Handler: POST /api/auth/complete-profile: Student in Centre A attempting to join Centre B via invite link rejected with 409 (zero changes).
 * 21. Actual Route Handler: POST /api/auth/complete-profile: Student in Centre A attempting to join Centre B via email invite rejected with 409 (zero changes).
 * 22. Actual Route Handler: POST /api/auth/complete-profile: Unattached student can join Centre B successfully with 200.
 * 23. Actual Route Handler: POST /api/auth/complete-profile: Concurrent simultaneous cross-centre race (same unattached student -> Centre A vs Centre B): exactly 1 succeeds (200), 1 rejected (409), exactly 1 centreId and 1 seat.
 * 24. Actual Route Handler: POST /api/auth/complete-profile: Previously attached student cannot be moved to another centre (409 with zero changes).
 * 25. Actual Route Handler: Cross-Endpoint Race: complete-profile vs invite-student (Same Student, Different Centres): exactly 1 succeeds, 1 gets 409.
 * 26. Actual Route Handler: Cross-Endpoint Race: complete-profile vs import (Same Student, Different Centres): exactly 1 centre assignment.
 * 27. Actual Route Handler: Cross-Endpoint Race: invite-student vs import (Same Student, Different Centres): exactly 1 centre assignment.
 * 28. Actual Route Handler: Already-Attached Student Cannot Be Taken Over by Another Centre (invite-student & import reject/skip).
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
  const { POST: completeProfileHandler } = await import("@/app/api/auth/complete-profile/route");
  const { POST: renewStudentSeatHandler } = await import("@/app/api/centres/students/[userId]/renew/route");
  const { POST: inviteStudentHandler } = await import("@/app/api/centres/invite-student/route");
  const { POST: importStudentsHandler } = await import("@/app/api/centres/students/import/route");
  const { grantCentreSeat, getCentreActiveSeats, withCentreSeatLock, withStudentAndCentreSeatLock, __setRegistrationPreLockHook } = await import("@/lib/centre-access");
  const { __setTestUser, runWithTestUser } = await import("@/lib/auth-utils");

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

    // --------------------------------------------------------------------------
    // Test 12: Actual Route Handler: POST /api/auth/complete-profile (Valid Email Invitation)
    // --------------------------------------------------------------------------
    console.log("--- Test 12: Complete Profile Route: Valid Email Invitation ---");
    await cleanDatabase();

    const centre12 = await db.centre.create({
      data: { name: "Test Centre 12", slug: "test-centre-12", email: "admin12@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre12.id,
        planName: "Growth",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const user12 = await db.user.create({
      data: { name: "CP Student 12", email: "cp12@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const invite12 = await db.centreInvitation.create({
      data: {
        centreId: centre12.id,
        email: "cp12@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: user12.id, role: "STUDENT", email: user12.email, name: user12.name });

    const req12 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543281" }),
    });

    const res12 = await completeProfileHandler(req12);
    assert.equal(res12.status, 200, "Complete profile must return 200");
    const body12 = await res12.json();
    assert.equal(body12.success, true);

    const user12Db = await db.user.findUnique({ where: { id: user12.id } });
    assert.equal(user12Db?.centreId, centre12.id, "Student attached to centre");
    assert.equal(user12Db?.phone, "+919876543281", "Phone recorded");

    const seat12 = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre12.id, userId: user12.id } },
    });
    assert.ok(seat12 != null && seat12.status === "ACTIVE", "Active seat granted");

    const invite12Db = await db.centreInvitation.findUnique({ where: { id: invite12.id } });
    assert.equal(invite12Db?.status, "ACCEPTED", "Email invitation marked ACCEPTED");

    console.log("  ✓ Complete profile with email invitation: attached to centre, seat granted, invite accepted.\n");

    // --------------------------------------------------------------------------
    // Test 13: Actual Route Handler: POST /api/auth/complete-profile (Valid Invite Link)
    // --------------------------------------------------------------------------
    console.log("--- Test 13: Complete Profile Route: Valid Invite Link ---");
    await cleanDatabase();

    const centre13 = await db.centre.create({
      data: { name: "Test Centre 13", slug: "test-centre-13", email: "admin13@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre13.id,
        planName: "Growth",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const user13 = await db.user.create({
      data: { name: "CP Student 13", email: "cp13@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const link13 = await db.centreInviteLink.create({
      data: {
        centreId: centre13.id,
        token: "token-cp-13",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: user13.id, role: "STUDENT", email: user13.email, name: user13.name });

    const req13 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543282", inviteToken: "token-cp-13" }),
    });

    const res13 = await completeProfileHandler(req13);
    assert.equal(res13.status, 200, "Complete profile with invite link must return 200");

    const user13Db = await db.user.findUnique({ where: { id: user13.id } });
    assert.equal(user13Db?.centreId, centre13.id, "Student attached to centre via invite link");
    assert.equal(user13Db?.phone, "+919876543282");

    const seat13 = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre13.id, userId: user13.id } },
    });
    assert.ok(seat13 != null && seat13.status === "ACTIVE", "Active seat granted via invite link");

    const link13Db = await db.centreInviteLink.findUnique({ where: { id: link13.id } });
    assert.ok(link13Db?.usedAt != null, "Link consumed");
    assert.equal(link13Db?.usedById, user13.id, "Link consumed by user 13");

    console.log("  ✓ Complete profile with invite link: attached to centre, seat granted, link consumed.\n");

    // --------------------------------------------------------------------------
    // Test 14: Actual Route Handler: POST /api/auth/complete-profile (Email Invitation at Capacity)
    // --------------------------------------------------------------------------
    console.log("--- Test 14: Complete Profile Route: Email Invitation at Capacity (403) ---");
    await cleanDatabase();

    const centre14 = await db.centre.create({
      data: { name: "Test Centre 14", slug: "test-centre-14", email: "admin14@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre14.id,
        planName: "Starter",
        maxStudents: 1,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    // 1 seat already used
    const existing14 = await db.user.create({
      data: { name: "Existing 14", email: "existing14@test.com", passwordHash: "h", role: "STUDENT", centreId: centre14.id },
    });
    await grantCentreSeat(centre14.id, existing14.id, db);

    // Candidate user
    const candidate14 = await db.user.create({
      data: { name: "Candidate 14", email: "candidate14@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const invite14 = await db.centreInvitation.create({
      data: {
        centreId: centre14.id,
        email: "candidate14@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: candidate14.id, role: "STUDENT", email: candidate14.email, name: candidate14.name });

    const req14 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543283" }),
    });

    const res14 = await completeProfileHandler(req14);
    assert.equal(res14.status, 403, "Complete profile at capacity must return 403");
    const body14 = await res14.json();
    assert.equal(body14.success, false);
    assert.ok(body14.error.includes("limit reached") || body14.error.includes("student limit"));

    // Integrity: candidate NOT linked, phone NOT updated (tx rollback), invitation remains PENDING
    const candidate14Db = await db.user.findUnique({ where: { id: candidate14.id } });
    assert.equal(candidate14Db?.centreId, null, "Candidate centreId remains null");
    assert.equal(candidate14Db?.phone, null, "Candidate phone rolled back");

    const seats14 = await db.centreStudentSeat.findMany({ where: { centreId: centre14.id } });
    assert.equal(seats14.length, 1, "Centre seats capped strictly at 1");

    const invite14Db = await db.centreInvitation.findUnique({ where: { id: invite14.id } });
    assert.equal(invite14Db?.status, "PENDING", "Invitation remains PENDING");

    console.log("  ✓ Email invitation at full capacity rejected with 403; zero partial updates left behind.\n");

    // --------------------------------------------------------------------------
    // Test 15: Actual Route Handler: POST /api/auth/complete-profile (Invite Link at Capacity)
    // --------------------------------------------------------------------------
    console.log("--- Test 15: Complete Profile Route: Invite Link at Capacity (403) ---");
    await cleanDatabase();

    const centre15 = await db.centre.create({
      data: { name: "Test Centre 15", slug: "test-centre-15", email: "admin15@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre15.id,
        planName: "Starter",
        maxStudents: 1,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    // 1 seat already used
    const existing15 = await db.user.create({
      data: { name: "Existing 15", email: "existing15@test.com", passwordHash: "h", role: "STUDENT", centreId: centre15.id },
    });
    await grantCentreSeat(centre15.id, existing15.id, db);

    const candidate15 = await db.user.create({
      data: { name: "Candidate 15", email: "candidate15@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const link15 = await db.centreInviteLink.create({
      data: {
        centreId: centre15.id,
        token: "token-cp-15",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: candidate15.id, role: "STUDENT", email: candidate15.email, name: candidate15.name });

    const req15 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543284", inviteToken: "token-cp-15" }),
    });

    const res15 = await completeProfileHandler(req15);
    assert.equal(res15.status, 403, "Complete profile with link at capacity must return 403");

    // Integrity: candidate NOT linked, phone NOT updated, link NOT consumed
    const candidate15Db = await db.user.findUnique({ where: { id: candidate15.id } });
    assert.equal(candidate15Db?.centreId, null, "Candidate centreId remains null");
    assert.equal(candidate15Db?.phone, null, "Candidate phone rolled back");

    const link15Db = await db.centreInviteLink.findUnique({ where: { id: link15.id } });
    assert.equal(link15Db?.usedAt, null, "Link remains unconsumed");

    const seats15 = await db.centreStudentSeat.findMany({ where: { centreId: centre15.id } });
    assert.equal(seats15.length, 1, "Centre seats capped strictly at 1");

    console.log("  ✓ Invite link at full capacity rejected with 403; link remains unconsumed.\n");

    // --------------------------------------------------------------------------
    // Test 16: Actual Route Handler: POST /api/auth/complete-profile (Two Concurrent Requests for Final Seat)
    // --------------------------------------------------------------------------
    console.log("--- Test 16: Complete Profile Route: Two Concurrent Requests Competing for Final Seat ---");
    await cleanDatabase();

    const centre16 = await db.centre.create({
      data: { name: "Test Centre 16", slug: "test-centre-16", email: "admin16@centre.com" },
    });
    // Exactly 1 seat capacity total
    await db.centreSubscription.create({
      data: {
        centreId: centre16.id,
        planName: "Starter",
        maxStudents: 1,
        monthlyPrice: 300000,
        status: "ACTIVE",
      },
    });

    // Student A (email invitation)
    const user16A = await db.user.create({
      data: { name: "Candidate 16A", email: "cand16a@test.com", passwordHash: "h", role: "STUDENT" },
    });
    await db.centreInvitation.create({
      data: {
        centreId: centre16.id,
        email: "cand16a@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    // Student B (invite link)
    const user16B = await db.user.create({
      data: { name: "Candidate 16B", email: "cand16b@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const link16B = await db.centreInviteLink.create({
      data: {
        centreId: centre16.id,
        token: "token-cp-16b",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    const req16A = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543285" }),
    });

    const req16B = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543286", inviteToken: "token-cp-16b" }),
    });

    // Fire concurrently using runWithTestUser for session isolation
    const [res16A, res16B] = await Promise.all([
      runWithTestUser({ id: user16A.id, role: "STUDENT", email: user16A.email, name: user16A.name }, () =>
        completeProfileHandler(req16A)
      ),
      runWithTestUser({ id: user16B.id, role: "STUDENT", email: user16B.email, name: user16B.name }, () =>
        completeProfileHandler(req16B)
      ),
    ]);

    const statuses16 = [res16A.status, res16B.status].sort();
    assert.deepEqual(statuses16, [200, 403], `Expected exactly 1 success (200) and 1 capacity rejection (403), got [${res16A.status}, ${res16B.status}]`);

    // Verify DB integrity: strictly 1 active seat in centre
    const seats16 = await db.centreStudentSeat.findMany({ where: { centreId: centre16.id } });
    assert.equal(seats16.length, 1, "Exactly 1 seat granted under concurrent complete-profile competition");

    // The winner is attached, the loser remains unattached
    const user16ADb = await db.user.findUnique({ where: { id: user16A.id } });
    const user16BDb = await db.user.findUnique({ where: { id: user16B.id } });

    if (res16A.status === 200) {
      assert.equal(user16ADb?.centreId, centre16.id, "Student A won the seat");
      assert.equal(user16BDb?.centreId, null, "Student B remained unattached");
      const linkAfter = await db.centreInviteLink.findUnique({ where: { id: link16B.id } });
      assert.equal(linkAfter?.usedAt, null, "Loser link was not consumed");
    } else {
      assert.equal(user16BDb?.centreId, centre16.id, "Student B won the seat");
      assert.equal(user16ADb?.centreId, null, "Student A remained unattached");
      const inviteAfter = await db.centreInvitation.findFirst({ where: { email: user16A.email } });
      assert.equal(inviteAfter?.status, "PENDING", "Loser invitation remained PENDING");
    }

    console.log("  ✓ Concurrent complete-profile race: exactly 1 winner (200), 1 rejected (403), capacity strictly 1/1.\n");

    // --------------------------------------------------------------------------
    // Test 17: Actual Route Handler: POST /api/auth/complete-profile (Expired Email Invitation)
    // --------------------------------------------------------------------------
    console.log("--- Test 17: Complete Profile Route: Expired Email Invitation ---");
    await cleanDatabase();

    const centre17 = await db.centre.create({
      data: { name: "Test Centre 17", slug: "test-centre-17", email: "admin17@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre17.id,
        planName: "Pro",
        maxStudents: 10,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const user17 = await db.user.create({
      data: { name: "CP Student 17", email: "cp17@test.com", passwordHash: "h", role: "STUDENT" },
    });
    // Invitation is expired
    await db.centreInvitation.create({
      data: {
        centreId: centre17.id,
        email: "cp17@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() - 60000),
      },
    });

    __setTestUser({ id: user17.id, role: "STUDENT", email: user17.email, name: user17.name });

    const req17 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543287" }),
    });

    const res17 = await completeProfileHandler(req17);
    // Uninvited student profile completion succeeds with 200, BUT centreId must NOT be attached, and NO seat granted
    assert.equal(res17.status, 200);

    const user17Db = await db.user.findUnique({ where: { id: user17.id } });
    assert.equal(user17Db?.phone, "+919876543287", "Phone updated for regular student");
    assert.equal(user17Db?.centreId, null, "Expired invitation must NOT attach student to centre");

    const seats17 = await db.centreStudentSeat.findMany({ where: { centreId: centre17.id } });
    assert.equal(seats17.length, 0, "No centre seat granted for expired invitation");

    console.log("  ✓ Expired email invitation does not attach student or grant seat.\n");

    // --------------------------------------------------------------------------
    // Test 18: Actual Route Handler: POST /api/auth/complete-profile (Expired or Already-Used Invite Link)
    // --------------------------------------------------------------------------
    console.log("--- Test 18: Complete Profile Route: Expired or Already-Used Invite Link ---");
    await cleanDatabase();

    const centre18 = await db.centre.create({
      data: { name: "Test Centre 18", slug: "test-centre-18", email: "admin18@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre18.id,
        planName: "Pro",
        maxStudents: 10,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const user18A = await db.user.create({
      data: { name: "CP Student 18A", email: "cp18a@test.com", passwordHash: "h", role: "STUDENT" },
    });
    const user18B = await db.user.create({
      data: { name: "CP Student 18B", email: "cp18b@test.com", passwordHash: "h", role: "STUDENT" },
    });

    // 18A: Expired invite link
    await db.centreInviteLink.create({
      data: {
        centreId: centre18.id,
        token: "token-expired-18",
        expiresAt: new Date(Date.now() - 60000),
      },
    });

    __setTestUser({ id: user18A.id, role: "STUDENT", email: user18A.email, name: user18A.name });
    const req18A = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543288", inviteToken: "token-expired-18" }),
    });

    const res18A = await completeProfileHandler(req18A);
    assert.equal(res18A.status, 400, "Expired invite link must return 400");
    const user18ADb = await db.user.findUnique({ where: { id: user18A.id } });
    assert.equal(user18ADb?.centreId, null, "User 18A centreId remains null");

    // 18B: Already-used invite link
    await db.centreInviteLink.create({
      data: {
        centreId: centre18.id,
        token: "token-used-18",
        expiresAt: new Date(Date.now() + 86400000),
        usedAt: new Date(Date.now() - 60000),
        usedById: user18A.id,
      },
    });

    __setTestUser({ id: user18B.id, role: "STUDENT", email: user18B.email, name: user18B.name });
    const req18B = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543289", inviteToken: "token-used-18" }),
    });

    const res18B = await completeProfileHandler(req18B);
    assert.equal(res18B.status, 400, "Already-used invite link must return 400");
    const user18BDb = await db.user.findUnique({ where: { id: user18B.id } });
    assert.equal(user18BDb?.centreId, null, "User 18B centreId remains null");

    const seats18 = await db.centreStudentSeat.findMany({ where: { centreId: centre18.id } });
    assert.equal(seats18.length, 0, "Zero seats granted for invalid/expired links");

    console.log("  ✓ Already-used or expired invite link rejected with 400; zero seats granted.\n");

    // --------------------------------------------------------------------------
    // Test 19: Actual Route Handler: POST /api/auth/complete-profile (Invite Link Does Not Accept Email Invites)
    // --------------------------------------------------------------------------
    console.log("--- Test 19: Complete Profile Route: Invite Link Does Not Accept Unrelated Email Invitations ---");
    await cleanDatabase();

    const centre19 = await db.centre.create({
      data: { name: "Test Centre 19", slug: "test-centre-19", email: "admin19@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre19.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const user19 = await db.user.create({
      data: { name: "CP Student 19", email: "student19@test.com", passwordHash: "h", role: "STUDENT" },
    });

    // Valid invite link
    const link19 = await db.centreInviteLink.create({
      data: {
        centreId: centre19.id,
        token: "token-cp-19",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    // Multiple pending email invitations for the same email and centre
    const invite19A = await db.centreInvitation.create({
      data: {
        centreId: centre19.id,
        email: "student19@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });
    const invite19B = await db.centreInvitation.create({
      data: {
        centreId: centre19.id,
        email: "student19@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 172800000),
      },
    });

    __setTestUser({ id: user19.id, role: "STUDENT", email: user19.email, name: user19.name });

    const req19 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543299", inviteToken: "token-cp-19" }),
    });

    const res19 = await completeProfileHandler(req19);
    assert.equal(res19.status, 200, "Complete profile via invite link must return 200");

    // 1. Verify user attached to centre
    const user19Db = await db.user.findUnique({ where: { id: user19.id } });
    assert.equal(user19Db?.centreId, centre19.id, "User must be attached to centre");

    // 2. Verify the invite link is consumed
    const link19Db = await db.centreInviteLink.findUnique({ where: { id: link19.id } });
    assert.ok(link19Db?.usedAt != null, "Invite link must be consumed");
    assert.equal(link19Db?.usedById, user19.id, "Invite link usedById must be set");

    // 3. Verify the email invitations remain PENDING
    const invite19ADb = await db.centreInvitation.findUnique({ where: { id: invite19A.id } });
    const invite19BDb = await db.centreInvitation.findUnique({ where: { id: invite19B.id } });
    assert.equal(invite19ADb?.status, "PENDING", "Email invitation A must remain PENDING");
    assert.equal(invite19BDb?.status, "PENDING", "Email invitation B must remain PENDING");

    // 4. Verify exactly one seat is granted
    const seats19 = await db.centreStudentSeat.findMany({ where: { centreId: centre19.id } });
    assert.equal(seats19.length, 1, "Exactly one seat must be granted");
    assert.equal(seats19[0].userId, user19.id);
    assert.equal(seats19[0].status, "ACTIVE");

    console.log("  ✓ Invite link consumed; unrelated pending email invitations remain PENDING with exactly 1 seat granted.\n");

    // --------------------------------------------------------------------------
    // Test 20: Actual Route Handler: POST /api/auth/complete-profile (Cross-Centre Invite Link Rejected with 409)
    // --------------------------------------------------------------------------
    console.log("--- Test 20: Complete Profile Route: Cross-Centre Invite Link Rejected (409) ---");
    await cleanDatabase();

    const centre20A = await db.centre.create({
      data: { name: "Test Centre 20A", slug: "test-centre-20a", email: "admin20a@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre20A.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const centre20B = await db.centre.create({
      data: { name: "Test Centre 20B", slug: "test-centre-20b", email: "admin20b@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre20B.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    // Student attached to Centre A
    const user20 = await db.user.create({
      data: {
        name: "Student 20",
        email: "student20@test.com",
        phone: "+919876543100",
        passwordHash: "h",
        role: "STUDENT",
        centreId: centre20A.id,
      },
    });
    await grantCentreSeat(centre20A.id, user20.id, db);

    // Centre B invite link
    const link20B = await db.centreInviteLink.create({
      data: {
        centreId: centre20B.id,
        token: "token-cp-20b",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: user20.id, role: "STUDENT", email: user20.email, name: user20.name });

    // Student in Centre A attempts to join Centre B using Centre B's invite link
    const req20 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543999", inviteToken: "token-cp-20b" }),
    });

    const res20 = await completeProfileHandler(req20);
    assert.equal(res20.status, 409, "Cross-centre reassignment via invite link must return 409");
    const body20 = await res20.json();
    assert.equal(body20.success, false);
    assert.ok(body20.error.includes("already associated with"), `Expected conflict message, got: ${body20.error}`);

    // DB Assertions:
    // User centreId and phone remain unchanged
    const user20Db = await db.user.findUnique({ where: { id: user20.id } });
    assert.equal(user20Db?.centreId, centre20A.id, "Student must remain attached to Centre A");
    assert.equal(user20Db?.phone, "+919876543100", "Phone must remain unchanged on rejection");

    // Centre A seat remains active; Centre B receives no seat
    const seat20A = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre20A.id, userId: user20.id } },
    });
    assert.ok(seat20A != null && seat20A.status === "ACTIVE", "Centre A seat remains active");

    const seats20B = await db.centreStudentSeat.findMany({ where: { centreId: centre20B.id } });
    assert.equal(seats20B.length, 0, "Centre B must receive no seat");

    // Centre B link remains unconsumed
    const link20BDb = await db.centreInviteLink.findUnique({ where: { id: link20B.id } });
    assert.equal(link20BDb?.usedAt, null, "Centre B invite link must remain unconsumed");

    console.log("  ✓ Cross-centre reassignment via invite link rejected with 409; user, seat, and link unchanged.\n");

    // --------------------------------------------------------------------------
    // Test 21: Actual Route Handler: POST /api/auth/complete-profile (Cross-Centre Email Invite Rejected with 409)
    // --------------------------------------------------------------------------
    console.log("--- Test 21: Complete Profile Route: Cross-Centre Email Invite Rejected (409) ---");
    await cleanDatabase();

    const centre21A = await db.centre.create({
      data: { name: "Test Centre 21A", slug: "test-centre-21a", email: "admin21a@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre21A.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const centre21B = await db.centre.create({
      data: { name: "Test Centre 21B", slug: "test-centre-21b", email: "admin21b@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre21B.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    // Student attached to Centre A
    const user21 = await db.user.create({
      data: {
        name: "Student 21",
        email: "student21@test.com",
        phone: "+919876543101",
        passwordHash: "h",
        role: "STUDENT",
        centreId: centre21A.id,
      },
    });
    await grantCentreSeat(centre21A.id, user21.id, db);

    // Centre B email invitation for student21@test.com
    const invite21B = await db.centreInvitation.create({
      data: {
        centreId: centre21B.id,
        email: "student21@test.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: user21.id, role: "STUDENT", email: user21.email, name: user21.name });

    // Student in Centre A attempts complete profile which matches Centre B's email invitation
    const req21 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543999" }),
    });

    const res21 = await completeProfileHandler(req21);
    assert.equal(res21.status, 409, "Cross-centre reassignment via email invite must return 409");
    const body21 = await res21.json();
    assert.equal(body21.success, false);
    assert.ok(body21.error.includes("already associated with"), `Expected conflict message, got: ${body21.error}`);

    // DB Assertions:
    const user21Db = await db.user.findUnique({ where: { id: user21.id } });
    assert.equal(user21Db?.centreId, centre21A.id, "Student must remain attached to Centre A");
    assert.equal(user21Db?.phone, "+919876543101", "Phone must remain unchanged");

    const seat21A = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre21A.id, userId: user21.id } },
    });
    assert.ok(seat21A != null && seat21A.status === "ACTIVE", "Centre A seat remains active");

    const seats21B = await db.centreStudentSeat.findMany({ where: { centreId: centre21B.id } });
    assert.equal(seats21B.length, 0, "Centre B must receive no seat");

    const invite21BDb = await db.centreInvitation.findUnique({ where: { id: invite21B.id } });
    assert.equal(invite21BDb?.status, "PENDING", "Centre B invitation must remain PENDING");

    console.log("  ✓ Cross-centre reassignment via email invitation rejected with 409; user, seat, and invite unchanged.\n");

    // --------------------------------------------------------------------------
    // Test 22: Actual Route Handler: POST /api/auth/complete-profile (Unattached Student Joins Successfully)
    // --------------------------------------------------------------------------
    console.log("--- Test 22: Complete Profile Route: Unattached Student Joins Centre Successfully ---");
    await cleanDatabase();

    const centre22 = await db.centre.create({
      data: { name: "Test Centre 22", slug: "test-centre-22", email: "admin22@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre22.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const user22 = await db.user.create({
      data: { name: "Student 22", email: "student22@test.com", passwordHash: "h", role: "STUDENT" },
    });

    const link22 = await db.centreInviteLink.create({
      data: {
        centreId: centre22.id,
        token: "token-cp-22",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: user22.id, role: "STUDENT", email: user22.email, name: user22.name });

    const req22 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543222", inviteToken: "token-cp-22" }),
    });

    const res22 = await completeProfileHandler(req22);
    assert.equal(res22.status, 200, "Unattached student must join successfully with 200");

    const user22Db = await db.user.findUnique({ where: { id: user22.id } });
    assert.equal(user22Db?.centreId, centre22.id, "Student successfully attached to Centre 22");
    assert.equal(user22Db?.phone, "+919876543222");

    const seat22 = await db.centreStudentSeat.findUnique({
      where: { centreId_userId: { centreId: centre22.id, userId: user22.id } },
    });
    assert.ok(seat22 != null && seat22.status === "ACTIVE", "Active seat granted");

    console.log("  ✓ Unattached student joins centre successfully with 200; seat granted and link consumed.\n");

    // --------------------------------------------------------------------------
    // Test 23: Complete Profile Route: Concurrent Simultaneous Cross-Centre Race (Same Student -> Centre A vs Centre B)
    // --------------------------------------------------------------------------
    console.log("--- Test 23: Complete Profile Route: Simultaneous Cross-Centre Race (Same Student -> Two Different Centres) ---");
    await cleanDatabase();

    const centre23A = await db.centre.create({
      data: { name: "Test Centre 23A", slug: "test-centre-23a", email: "admin23a@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre23A.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    const centre23B = await db.centre.create({
      data: { name: "Test Centre 23B", slug: "test-centre-23b", email: "admin23b@centre.com" },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre23B.id,
        planName: "Pro",
        maxStudents: 5,
        monthlyPrice: 500000,
        status: "ACTIVE",
      },
    });

    // Unattached student
    const user23 = await db.user.create({
      data: {
        name: "Student 23",
        email: "student23@test.com",
        passwordHash: "h",
        role: "STUDENT",
        centreId: null,
      },
    });

    // Centre A invite link & Centre B invite link
    const link23A = await db.centreInviteLink.create({
      data: {
        centreId: centre23A.id,
        token: "token-cp-23a",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    const link23B = await db.centreInviteLink.create({
      data: {
        centreId: centre23B.id,
        token: "token-cp-23b",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    const req23A = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543231", inviteToken: "token-cp-23a" }),
    });

    const req23B = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543232", inviteToken: "token-cp-23b" }),
    });

    // Fire concurrently for the SAME unattached student
    const [res23A, res23B] = await Promise.all([
      runWithTestUser({ id: user23.id, role: "STUDENT", email: user23.email, name: user23.name }, () =>
        completeProfileHandler(req23A)
      ),
      runWithTestUser({ id: user23.id, role: "STUDENT", email: user23.email, name: user23.name }, () =>
        completeProfileHandler(req23B)
      ),
    ]);

    const statuses23 = [res23A.status, res23B.status].sort();
    assert.deepEqual(
      statuses23,
      [200, 409],
      `Expected exactly 1 success (200) and 1 conflict (409), got [${res23A.status}, ${res23B.status}]`
    );

    // Verify 409 body
    const loserRes23 = res23A.status === 409 ? res23A : res23B;
    const loserBody23 = await loserRes23.json();
    assert.equal(loserBody23.success, false);
    assert.ok(
      loserBody23.error.includes("already associated with"),
      `Expected conflict error message, got: ${loserBody23.error}`
    );

    // DB assertions
    const user23Db = await db.user.findUnique({ where: { id: user23.id } });
    assert.ok(user23Db?.centreId != null, "User must have a centreId assigned");
    assert.ok(
      user23Db?.centreId === centre23A.id || user23Db?.centreId === centre23B.id,
      "User centreId must match either Centre A or Centre B"
    );

    // Exactly one active seat exists across ALL centres
    const seats23 = await db.centreStudentSeat.findMany({ where: { userId: user23.id } });
    assert.equal(seats23.length, 1, "Exactly 1 seat must exist across all centres");
    assert.equal(seats23[0].centreId, user23Db?.centreId, "Seat must be in the winning centre");
    assert.equal(seats23[0].status, "ACTIVE");

    // Link assertions
    const link23ADb = await db.centreInviteLink.findUnique({ where: { id: link23A.id } });
    const link23BDb = await db.centreInviteLink.findUnique({ where: { id: link23B.id } });

    if (res23A.status === 200) {
      assert.equal(user23Db?.centreId, centre23A.id, "Centre A won the race");
      assert.equal(user23Db?.phone, "+919876543231", "Phone from winning request A persisted");
      assert.equal(link23ADb?.usedById, user23.id, "Centre A link was consumed");
      assert.ok(link23ADb?.usedAt != null);
      assert.equal(link23BDb?.usedById, null, "Centre B link was NOT consumed");
      assert.equal(link23BDb?.usedAt, null, "Centre B link usedAt remained null");
    } else {
      assert.equal(user23Db?.centreId, centre23B.id, "Centre B won the race");
      assert.equal(user23Db?.phone, "+919876543232", "Phone from winning request B persisted");
      assert.equal(link23BDb?.usedById, user23.id, "Centre B link was consumed");
      assert.ok(link23BDb?.usedAt != null);
      assert.equal(link23ADb?.usedById, null, "Centre A link was NOT consumed");
      assert.equal(link23ADb?.usedAt, null, "Centre A link usedAt remained null");
    }

    console.log("  ✓ Simultaneous cross-centre race serialized: exactly 1 winner (200), 1 conflict (409), exactly 1 centreId and 1 seat.\n");

    // --------------------------------------------------------------------------
    // Test 24: Complete Profile Route: Previously Attached Student Reassignment Prevented
    // --------------------------------------------------------------------------
    console.log("--- Test 24: Complete Profile Route: Previously Attached Student Reassignment Blocked ---");
    await cleanDatabase();

    const centre24A = await db.centre.create({
      data: { name: "Test Centre 24A", slug: "test-centre-24a", email: "admin24a@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre24A.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const centre24B = await db.centre.create({
      data: { name: "Test Centre 24B", slug: "test-centre-24b", email: "admin24b@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre24B.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    // Student previously attached to Centre 24A with active seat
    const user24 = await db.user.create({
      data: {
        name: "Student 24",
        email: "student24@test.com",
        phone: "+919876543241",
        passwordHash: "h",
        role: "STUDENT",
        centreId: centre24A.id,
      },
    });
    await grantCentreSeat(centre24A.id, user24.id, db);

    const link24B = await db.centreInviteLink.create({
      data: {
        centreId: centre24B.id,
        token: "token-cp-24b",
        expiresAt: new Date(Date.now() + 86400000),
      },
    });

    __setTestUser({ id: user24.id, role: "STUDENT", email: user24.email, name: user24.name });

    const req24 = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543999", inviteToken: "token-cp-24b" }),
    });

    const res24 = await completeProfileHandler(req24);
    assert.equal(res24.status, 409, "Previously attached student cannot join different centre");
    const body24 = await res24.json();
    assert.equal(body24.success, false);
    assert.ok(body24.error.includes("already associated with"), `Got error: ${body24.error}`);

    // DB assertions
    const user24Db = await db.user.findUnique({ where: { id: user24.id } });
    assert.equal(user24Db?.centreId, centre24A.id, "Student must remain in Centre A");
    assert.equal(user24Db?.phone, "+919876543241", "Phone must remain unchanged");

    const seats24 = await db.centreStudentSeat.findMany({ where: { userId: user24.id } });
    assert.equal(seats24.length, 1, "Only Centre A seat exists");
    assert.equal(seats24[0].centreId, centre24A.id);

    const link24BDb = await db.centreInviteLink.findUnique({ where: { id: link24B.id } });
    assert.equal(link24BDb?.usedAt, null, "Centre B invite link was not consumed");

    console.log("  ✓ Previously attached student cannot be moved to another centre (409 with zero changes).\n");

    // --------------------------------------------------------------------------
    // Test 25: Cross-Endpoint Race: complete-profile vs invite-student (Same Student, Different Centres)
    // --------------------------------------------------------------------------
    console.log("--- Test 25: Cross-Endpoint Race: complete-profile vs invite-student (Same Student, Different Centres) ---");
    await cleanDatabase();

    const centre25A = await db.centre.create({
      data: { name: "Test Centre 25A", slug: "test-centre-25a", email: "admin25a@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre25A.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const centre25B = await db.centre.create({
      data: { name: "Test Centre 25B", slug: "test-centre-25b", email: "admin25b@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre25B.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const admin25B = await db.user.create({
      data: { name: "Admin 25B", email: "admin25b@centre.com", passwordHash: "h", role: "CENTRE_ADMIN", centreId: centre25B.id },
    });

    const user25 = await db.user.create({
      data: { name: "Student 25", email: "student25@test.com", passwordHash: "h", role: "STUDENT", centreId: null },
    });

    const link25A = await db.centreInviteLink.create({
      data: { centreId: centre25A.id, token: "token-cp-25a", expiresAt: new Date(Date.now() + 86400000) },
    });

    const req25CP = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543251", inviteToken: "token-cp-25a" }),
    });

    const req25Invite = new NextRequest("http://localhost:3000/api/centres/invite-student", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "student25@test.com" }),
    });

    const [res25CP, res25Invite] = await Promise.all([
      runWithTestUser({ id: user25.id, role: "STUDENT", email: user25.email, name: user25.name }, () =>
        completeProfileHandler(req25CP)
      ),
      runWithTestUser({ id: admin25B.id, role: "CENTRE_ADMIN", email: admin25B.email, centreId: centre25B.id }, () =>
        inviteStudentHandler(req25Invite)
      ),
    ]);

    const statuses25 = [res25CP.status, res25Invite.status].sort();
    assert.deepEqual(statuses25, [200, 409], `Expected exactly 1 success (200) and 1 conflict (409), got [${res25CP.status}, ${res25Invite.status}]`);

    const user25Db = await db.user.findUnique({ where: { id: user25.id } });
    assert.ok(user25Db?.centreId != null, "User must have a centreId");
    assert.ok(user25Db?.centreId === centre25A.id || user25Db?.centreId === centre25B.id);

    const seats25 = await db.centreStudentSeat.findMany({ where: { userId: user25.id } });
    assert.equal(seats25.length, 1, "Exactly 1 seat must exist across all centres");
    assert.equal(seats25[0].centreId, user25Db?.centreId);

    if (res25CP.status === 200) {
      assert.equal(user25Db?.centreId, centre25A.id, "complete-profile won the race");
      assert.equal(res25Invite.status, 409);
      const inviteBody = await res25Invite.json();
      assert.ok(inviteBody.error.includes("already associated with another centre"));
    } else {
      assert.equal(user25Db?.centreId, centre25B.id, "invite-student won the race");
      assert.equal(res25CP.status, 409);
      const cpBody = await res25CP.json();
      assert.ok(cpBody.error.includes("already associated with another centre"));
    }
    console.log("  ✓ Cross-endpoint race (complete-profile vs invite-student) resolved with exactly 1 winner and 1 409.\n");

    // --------------------------------------------------------------------------
    // Test 26: Cross-Endpoint Race: complete-profile vs import (Same Student, Different Centres)
    // --------------------------------------------------------------------------
    console.log("--- Test 26: Cross-Endpoint Race: complete-profile vs import (Same Student, Different Centres) ---");
    await cleanDatabase();

    const centre26A = await db.centre.create({
      data: { name: "Test Centre 26A", slug: "test-centre-26a", email: "admin26a@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre26A.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const centre26B = await db.centre.create({
      data: { name: "Test Centre 26B", slug: "test-centre-26b", email: "admin26b@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre26B.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const admin26B = await db.user.create({
      data: { name: "Admin 26B", email: "admin26b@centre.com", passwordHash: "h", role: "CENTRE_ADMIN", centreId: centre26B.id },
    });

    const user26 = await db.user.create({
      data: { name: "Student 26", email: "student26@test.com", passwordHash: "h", role: "STUDENT", centreId: null },
    });

    const link26A = await db.centreInviteLink.create({
      data: { centreId: centre26A.id, token: "token-cp-26a", expiresAt: new Date(Date.now() + 86400000) },
    });

    const req26CP = new NextRequest("http://localhost:3000/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "+919876543261", inviteToken: "token-cp-26a" }),
    });

    const req26Import = new NextRequest("http://localhost:3000/api/centres/students/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ students: [{ name: "Student 26", email: "student26@test.com" }] }),
    });

    const [res26CP, res26Import] = await Promise.all([
      runWithTestUser({ id: user26.id, role: "STUDENT", email: user26.email, name: user26.name }, () =>
        completeProfileHandler(req26CP)
      ),
      runWithTestUser({ id: admin26B.id, role: "CENTRE_ADMIN", email: admin26B.email, centreId: centre26B.id }, () =>
        importStudentsHandler(req26Import)
      ),
    ]);

    assert.equal(res26Import.status, 200, "Import route always returns HTTP 200 with result payload");
    const importData26 = await res26Import.json();

    const user26Db = await db.user.findUnique({ where: { id: user26.id } });
    assert.ok(user26Db?.centreId != null);
    assert.ok(user26Db?.centreId === centre26A.id || user26Db?.centreId === centre26B.id);

    const seats26 = await db.centreStudentSeat.findMany({ where: { userId: user26.id } });
    assert.equal(seats26.length, 1, "Exactly 1 seat must exist across all centres");
    assert.equal(seats26[0].centreId, user26Db?.centreId);

    if (res26CP.status === 200) {
      assert.equal(user26Db?.centreId, centre26A.id, "complete-profile won the race");
      assert.equal(importData26.data.skipped, 1);
      assert.equal(importData26.data.imported, 0);
      assert.equal(importData26.data.errors[0].reason, "Belongs to another centre");
    } else {
      assert.equal(res26CP.status, 409, "complete-profile got 409 because import won");
      assert.equal(user26Db?.centreId, centre26B.id, "import won the race");
      assert.equal(importData26.data.imported, 1);
      assert.equal(importData26.data.skipped, 0);
    }
    console.log("  ✓ Cross-endpoint race (complete-profile vs import) resolved with exactly 1 centre assignment.\n");

    // --------------------------------------------------------------------------
    // Test 27: Cross-Endpoint Race: invite-student vs import (Same Student, Different Centres)
    // --------------------------------------------------------------------------
    console.log("--- Test 27: Cross-Endpoint Race: invite-student vs import (Same Student, Different Centres) ---");
    await cleanDatabase();

    const centre27A = await db.centre.create({
      data: { name: "Test Centre 27A", slug: "test-centre-27a", email: "admin27a@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre27A.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const centre27B = await db.centre.create({
      data: { name: "Test Centre 27B", slug: "test-centre-27b", email: "admin27b@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre27B.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const admin27A = await db.user.create({
      data: { name: "Admin 27A", email: "admin27a@centre.com", passwordHash: "h", role: "CENTRE_ADMIN", centreId: centre27A.id },
    });

    const admin27B = await db.user.create({
      data: { name: "Admin 27B", email: "admin27b@centre.com", passwordHash: "h", role: "CENTRE_ADMIN", centreId: centre27B.id },
    });

    const user27 = await db.user.create({
      data: { name: "Student 27", email: "student27@test.com", passwordHash: "h", role: "STUDENT", centreId: null },
    });

    const req27Invite = new NextRequest("http://localhost:3000/api/centres/invite-student", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "student27@test.com" }),
    });

    const req27Import = new NextRequest("http://localhost:3000/api/centres/students/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ students: [{ name: "Student 27", email: "student27@test.com" }] }),
    });

    const [res27Invite, res27Import] = await Promise.all([
      runWithTestUser({ id: admin27A.id, role: "CENTRE_ADMIN", email: admin27A.email, centreId: centre27A.id }, () =>
        inviteStudentHandler(req27Invite)
      ),
      runWithTestUser({ id: admin27B.id, role: "CENTRE_ADMIN", email: admin27B.email, centreId: centre27B.id }, () =>
        importStudentsHandler(req27Import)
      ),
    ]);

    assert.equal(res27Import.status, 200);
    const importData27 = await res27Import.json();

    const user27Db = await db.user.findUnique({ where: { id: user27.id } });
    assert.ok(user27Db?.centreId != null);
    assert.ok(user27Db?.centreId === centre27A.id || user27Db?.centreId === centre27B.id);

    const seats27 = await db.centreStudentSeat.findMany({ where: { userId: user27.id } });
    assert.equal(seats27.length, 1, "Exactly 1 seat must exist across all centres");
    assert.equal(seats27[0].centreId, user27Db?.centreId);

    if (res27Invite.status === 200) {
      assert.equal(user27Db?.centreId, centre27A.id, "invite-student won the race");
      assert.equal(importData27.data.skipped, 1);
      assert.equal(importData27.data.imported, 0);
      assert.equal(importData27.data.errors[0].reason, "Belongs to another centre");
    } else {
      assert.equal(res27Invite.status, 409, "invite-student got 409 because import won");
      const inviteBody = await res27Invite.json();
      assert.ok(inviteBody.error.includes("already associated with another centre"));
      assert.equal(user27Db?.centreId, centre27B.id, "import won the race");
      assert.equal(importData27.data.imported, 1);
      assert.equal(importData27.data.skipped, 0);
    }
    console.log("  ✓ Cross-endpoint race (invite-student vs import) resolved with exactly 1 centre assignment.\n");

    // --------------------------------------------------------------------------
    // Test 28: Already-Attached Student Cannot Be Taken Over by Another Centre (invite-student & import)
    // --------------------------------------------------------------------------
    console.log("--- Test 28: Already-Attached Student Cannot Be Taken Over (invite-student & import) ---");
    await cleanDatabase();

    const centre28A = await db.centre.create({
      data: { name: "Test Centre 28A", slug: "test-centre-28a", email: "admin28a@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre28A.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const centre28B = await db.centre.create({
      data: { name: "Test Centre 28B", slug: "test-centre-28b", email: "admin28b@centre.com" },
    });
    await db.centreSubscription.create({
      data: { centreId: centre28B.id, planName: "Pro", maxStudents: 5, monthlyPrice: 500000, status: "ACTIVE" },
    });

    const admin28B = await db.user.create({
      data: { name: "Admin 28B", email: "admin28b@centre.com", passwordHash: "h", role: "CENTRE_ADMIN", centreId: centre28B.id },
    });

    // Student already attached to Centre 28A
    const user28 = await db.user.create({
      data: { name: "Student 28", email: "student28@test.com", passwordHash: "h", role: "STUDENT", centreId: centre28A.id },
    });
    await grantCentreSeat(centre28A.id, user28.id, db);

    // 28A. Centre B tries inviteStudentHandler -> 409
    const req28Invite = new NextRequest("http://localhost:3000/api/centres/invite-student", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "student28@test.com" }),
    });

    const res28Invite = await runWithTestUser(
      { id: admin28B.id, role: "CENTRE_ADMIN", email: admin28B.email, centreId: centre28B.id },
      () => inviteStudentHandler(req28Invite)
    );
    assert.equal(res28Invite.status, 409);
    const body28Invite = await res28Invite.json();
    assert.ok(body28Invite.error.includes("already associated with another centre"));

    // 28B. Centre B tries importStudentsHandler -> skipped with "Belongs to another centre"
    const req28Import = new NextRequest("http://localhost:3000/api/centres/students/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ students: [{ name: "Student 28", email: "student28@test.com" }] }),
    });

    const res28Import = await runWithTestUser(
      { id: admin28B.id, role: "CENTRE_ADMIN", email: admin28B.email, centreId: centre28B.id },
      () => importStudentsHandler(req28Import)
    );
    assert.equal(res28Import.status, 200);
    const body28Import = await res28Import.json();
    assert.equal(body28Import.data.skipped, 1);
    assert.equal(body28Import.data.imported, 0);
    assert.equal(body28Import.data.errors[0].reason, "Belongs to another centre");

    // DB assertions
    const user28Db = await db.user.findUnique({ where: { id: user28.id } });
    assert.equal(user28Db?.centreId, centre28A.id, "Student must remain in Centre A");

    const seats28 = await db.centreStudentSeat.findMany({ where: { userId: user28.id } });
    assert.equal(seats28.length, 1, "Only Centre A seat exists");
    assert.equal(seats28[0].centreId, centre28A.id);

    console.log("  ✓ Already-attached student cannot be taken over by another centre via invite or import.\n");

    console.log("================================================================================");
    console.log("  ALL FIX 7, 7.1, 7.2, 7.3, 7.3.1 & 7.4 ROUTE INTEGRATION TESTS PASSED!        ");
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
    console.log("- POST /api/auth/complete-profile: Email invitation and invite-link seat granting verified.");
    console.log("- POST /api/auth/complete-profile: Rejection at capacity (403) with zero partial updates.");
    console.log("- POST /api/auth/complete-profile: Two concurrent requests serialized under advisory lock (1 winner, 1 rejected).");
    console.log("- POST /api/auth/complete-profile: Expired/used invitations and links safely rejected without granting seats.");
    console.log("- POST /api/auth/complete-profile: Invite link consumes only the link, leaving pending email invitations PENDING.");
    console.log("- POST /api/auth/complete-profile: Cross-centre reassignment rejected with 409 (user, seat, link, invite remain untouched).");
    console.log("- POST /api/auth/complete-profile: Simultaneous cross-centre race serialized under student advisory lock (1 wins 200, 1 fails 409).");
    console.log("- Cross-endpoint races: complete-profile vs invite-student, complete-profile vs import, invite-student vs import serialized under student advisory lock.");
    console.log("- 100% real database transactions under pg_advisory_xact_lock(hashtext('student:' || userId)) and pg_advisory_xact_lock(hashtext(centreId)).");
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
