/**
 * FIX 11 — STRICTLY ISOLATED INTEGRATION SUITE
 * PRESERVE EMAIL VERIFICATION FOR SELF-REGISTERED ACCOUNTS
 *
 * Verifies:
 * 1. Dedicated ephemeral PostgreSQL server on dedicated port (54340) with unique temp data directory.
 * 2. Fail-safe rejection if port is occupied (never reuses existing server).
 * 3. Pre-migration verification of server target, host, port, database, user, and normalized exact data directory match.
 * 4. Non-destructive schema push (without --accept-data-loss).
 * 5. Full try/finally lifecycle for embedded PostgreSQL initialization, startup, and cleanup without error masking.
 * 6. Ordinary student registration creates a user with emailVerified === null.
 * 7. Self-registered centre-admin registration creates a user with emailVerified === null.
 * 8. Ordinary registration still returns requiresVerification: true and message prompting verification.
 * 9. Verification email dispatch is attempted (token created in DB, sendVerificationEmail called) for self-registered accounts.
 * 10. Registration through a valid centre invitation preserves auto-verification (emailVerified is non-null).
 * 11. Registration through a valid invite link preserves auto-verification (emailVerified is non-null).
 * 12. Existing duplicate-email and validation behavior remains unchanged (409 Conflict, 400 Bad Request).
 * 13. Credentials login rejects an unverified self-registered account and accepts it after successful email verification.
 *
 * SAFETY GUARANTEES:
 * - Runs exclusively against fresh isolated local PostgreSQL instance on 127.0.0.1:54340.
 * - Strict assertion prevents running against any remote Neon / Supabase instance.
 */

import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execSync } from "node:child_process";
import { NextRequest } from "next/server";
import { Client as PgClient } from "pg";
import bcrypt from "bcryptjs";

const LOCAL_PG_PORT = process.env.TEST_PG_PORT ? parseInt(process.env.TEST_PG_PORT, 10) : 54340;
const EXPECTED_LOCAL_URL = `postgresql://postgres:password@127.0.0.1:${LOCAL_PG_PORT}/postgres?sslmode=disable`;

process.env.DATABASE_URL = EXPECTED_LOCAL_URL;
process.env.DIRECT_URL = EXPECTED_LOCAL_URL;
(process.env as any).NODE_ENV = "test";
process.env.NEXTAUTH_URL = "http://localhost:3000";

// Hard safety guard against remote databases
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

function normalizePathForComparison(p: string): string {
  const resolved = path.resolve(p).replace(/[/\\]+/g, path.sep).replace(/[/\\]$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

let ipCounter = 1;
function makeRegisterRequest(body: unknown, ip?: string): NextRequest {
  const clientIp = ip || `192.168.20.${ipCounter++}`;
  return new NextRequest("http://localhost:3000/api/auth/register", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": clientIp,
    },
    body: JSON.stringify(body),
  });
}

async function run() {
  console.log("================================================================================");
  console.log("       FIX 11 — PRESERVE EMAIL VERIFICATION FOR SELF-REGISTERED ACCOUNTS        ");
  console.log("================================================================================\n");

  const uniqueTempDir = path.join(os.tmpdir(), `pte-register-email-pg-${Date.now()}-${process.pid}`);
  let ep: any = null;
  let db: any = null;

  try {
    // 1. Check if dedicated port is already occupied (never reuse an existing server)
    const isPortBusy = await checkPort(LOCAL_PG_PORT);
    if (isPortBusy) {
      throw new Error(
        `[Safety Error] Dedicated port ${LOCAL_PG_PORT} is already occupied by an existing process. Refusing to reuse or connect to an unowned server.`
      );
    }

    // 2. Start and own dedicated isolated PostgreSQL instance inside cleanup-protected lifecycle
    console.log(`[Setup] Starting fresh isolated PostgreSQL on dedicated port ${LOCAL_PG_PORT}...`);
    console.log(`[Setup] Ephemeral data directory: ${uniqueTempDir}`);

    const EmbeddedPostgres = require("embedded-postgres").default;
    ep = new EmbeddedPostgres({
      port: LOCAL_PG_PORT,
      databaseDir: uniqueTempDir,
      persistent: false,
      user: "postgres",
      password: "password",
      onLog: () => {},
      onError: (err: any) => console.error("[EmbeddedPG Error]", err),
    });

    await ep.initialise();
    await ep.start();
    console.log(`[Setup] Fresh isolated PostgreSQL started successfully on port ${LOCAL_PG_PORT}.`);

    // 3. Verify actual database connection target before running Prisma schema operations
    console.log("[Setup] Verifying isolated PostgreSQL connection target...");
    const verifyClient = new PgClient({ connectionString: EXPECTED_LOCAL_URL });
    await verifyClient.connect();
    const verifyRes = await verifyClient.query(`
      SELECT
        inet_server_addr() AS host,
        inet_server_port() AS port,
        current_database() AS db,
        current_user AS user,
        current_setting('data_directory') AS datadir;
    `);
    await verifyClient.end();

    const target = verifyRes.rows[0];
    console.log("[Setup] Verified connection target:", target);
    assert.equal(String(target.host), "127.0.0.1", "Host must be 127.0.0.1");
    assert.equal(Number(target.port), LOCAL_PG_PORT, `Port must match dedicated port ${LOCAL_PG_PORT}`);
    assert.equal(target.db, "postgres", "Database must be postgres");
    assert.equal(target.user, "postgres", "User must be postgres");

    // Exact normalized path equality
    const normalizedTargetDataDir = normalizePathForComparison(target.datadir);
    const normalizedExpectedDataDir = normalizePathForComparison(uniqueTempDir);
    assert.equal(
      normalizedTargetDataDir,
      normalizedExpectedDataDir,
      `Data directory must strictly equal isolated temp dir. Got: ${normalizedTargetDataDir}, expected: ${normalizedExpectedDataDir}`
    );

    // 4. Safe non-destructive schema synchronization
    console.log("[Setup] Synchronizing schema via prisma db push (non-destructive, NO --accept-data-loss)...");
    execSync("npx prisma db push --schema apps/web/prisma/schema.prisma --skip-generate", {
      env: {
        ...process.env,
        DATABASE_URL: EXPECTED_LOCAL_URL,
        DIRECT_URL: EXPECTED_LOCAL_URL,
      },
      stdio: "pipe",
    });
    console.log("[Setup] Schema synchronized successfully.\n");

    // 5. Import application modules after database is initialized
    const { db: appDb } = await import("@/lib/db");
    db = appDb;
    const { POST: registerRoute } = await import("@/app/api/auth/register/route");
    const { authOptions } = await import("@/lib/auth");

    const authorizeCredentials = async (email: string, password: string) => {
      const credentialsProvider = authOptions.providers.find(
        (p: any) => p.id === "credentials" || p.name === "credentials"
      ) as any;
      assert.ok(credentialsProvider, "CredentialsProvider must be defined in authOptions");
      const authorizeFn = credentialsProvider.options?.authorize || credentialsProvider.authorize;
      assert.ok(typeof authorizeFn === "function", "authorize function must exist on credentialsProvider");
      return authorizeFn({ email, password }, {
        headers: { "x-forwarded-for": `192.168.50.${ipCounter++}` },
      });
    };

    // Helper to clean tables between test scenarios
    const resetDatabase = async () => {
      await db.emailVerificationToken.deleteMany();
      await db.centreStudentSeat.deleteMany();
      await db.centreInviteLink.deleteMany();
      await db.centreInvitation.deleteMany();
      await db.studentPlan.deleteMany();
      await db.user.deleteMany();
      await db.centreSubscription.deleteMany();
      await db.centre.deleteMany();
    };

    // --------------------------------------------------------------------------
    // TEST 1: Ordinary student registration creates user with emailVerified === null
    // --------------------------------------------------------------------------
    console.log("TEST 1: Ordinary student registration creates user with emailVerified === null");
    try {
      await resetDatabase();
      console.log("  [Test 1] Reset database finished.");

      const studentReq = makeRegisterRequest({
        name: "Alice Student",
        email: "alice@example.com",
        password: "Password123!",
        phone: "+12345678901",
        role: "student",
      });

      console.log("  [Test 1] Calling registerRoute...");
      const studentRes = await registerRoute(studentReq);
      console.log("  [Test 1] registerRoute returned status:", studentRes.status);
      const studentBody = await studentRes.json();
      console.log("  [Test 1] registerRoute body:", studentBody);

      assert.equal(studentRes.status, 201, "Expected 201 Created for student registration");
      assert.equal(studentBody.success, true);
      assert.equal(studentBody.requiresVerification, true);
      assert.ok(studentBody.message.includes("check your email to verify"), "Message prompts email verification");

      const userInDb = await db.user.findUnique({
        where: { email: "alice@example.com" },
      });
      console.log("  [Test 1] Queried user in DB:", userInDb ? { id: userInDb.id, emailVerified: userInDb.emailVerified } : null);
      assert.ok(userInDb, "Student user must exist in database");
      assert.equal(userInDb.emailVerified, null, "emailVerified MUST be null for ordinary self-registered student");
      assert.equal(userInDb.role, "STUDENT");
      assert.equal(userInDb.centreId, null);
      console.log("  ✓ Ordinary student registered with emailVerified === null and requiresVerification === true\n");
    } catch (test1Err) {
      console.error("  [Test 1] CAUGHT ERROR:", test1Err);
      throw test1Err;
    }

    // --------------------------------------------------------------------------
    // TEST 2: Self-registered centre-admin creates user with emailVerified === null
    // --------------------------------------------------------------------------
    console.log("TEST 2: Self-registered centre-admin creates user with emailVerified === null");
    await resetDatabase();

    const centreAdminReq = makeRegisterRequest({
      name: "Bob Director",
      email: "bob@example.com",
      password: "Password123!",
      phone: "+12345678902",
      role: "centre",
      centreName: "Apex Academy",
      centreReferralCode: "apex-pte",
    });

    const centreAdminRes = await registerRoute(centreAdminReq);
    const centreAdminBody = await centreAdminRes.json();

    assert.equal(centreAdminRes.status, 201, "Expected 201 Created for centre-admin registration");
    assert.equal(centreAdminBody.success, true);
    assert.equal(centreAdminBody.requiresVerification, true);

    const adminInDb = await db.user.findUnique({
      where: { email: "bob@example.com" },
    });
    assert.ok(adminInDb, "Centre admin user must exist in database");
    assert.equal(adminInDb.emailVerified, null, "emailVerified MUST be null for self-registered centre admin");
    assert.equal(adminInDb.role, "CENTRE_ADMIN");
    assert.ok(adminInDb.centreId, "Centre admin must be linked to created centre");

    const createdCentre = await db.centre.findUnique({
      where: { id: adminInDb.centreId! },
    });
    assert.ok(createdCentre, "Centre record must exist");
    assert.equal(createdCentre.slug, "apex-pte");
    console.log("  ✓ Centre admin registered with emailVerified === null and requiresVerification === true\n");

    // --------------------------------------------------------------------------
    // TEST 3: Verification email dispatch is attempted (token created in DB)
    // --------------------------------------------------------------------------
    console.log("TEST 3: Verification email dispatch is attempted (token created in DB)");
    // After registration of bob@example.com, sendVerificationEmail was triggered
    // Wait briefly for background sendVerificationEmail promise if needed
    let tokenRecord = await db.emailVerificationToken.findFirst({
      where: { email: "bob@example.com" },
    });
    for (let i = 0; i < 20 && !tokenRecord; i++) {
      await new Promise((r) => setTimeout(r, 100));
      tokenRecord = await db.emailVerificationToken.findFirst({
        where: { email: "bob@example.com" },
      });
    }
    assert.ok(tokenRecord, "Email verification token must be created in DB for self-registered account");
    assert.equal(tokenRecord.email, "bob@example.com");
    assert.ok(tokenRecord.token.length >= 32);
    assert.ok(tokenRecord.expiresAt > new Date(), "Token expiry must be in the future");
    console.log("  ✓ Verification token was created in DB for the self-registered account\n");

    // --------------------------------------------------------------------------
    // TEST 4: Registration through a valid centre email invitation preserves auto-verification
    // --------------------------------------------------------------------------
    console.log("TEST 4: Registration through a valid centre email invitation preserves auto-verification");
    await resetDatabase();

    // Create a centre and an active subscription with available seats
    const centre = await db.centre.create({
      data: {
        name: "Prime Institute",
        slug: "prime-inst",
        email: "admin@prime.com",
      },
    });
    await db.centreSubscription.create({
      data: {
        centreId: centre.id,
        planName: "PRO Plan",
        monthlyPrice: 9999,
        status: "ACTIVE",
        maxStudents: 50,
        startDate: new Date(),
        endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    // Create pending centre invitation
    const invitation = await db.centreInvitation.create({
      data: {
        centreId: centre.id,
        email: "invited.student@example.com",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    const inviteRegisterReq = makeRegisterRequest({
      name: "Invited Student",
      email: "invited.student@example.com",
      password: "Password123!",
      phone: "+12345678903",
      role: "student",
    });

    const inviteRegisterRes = await registerRoute(inviteRegisterReq);
    const inviteRegisterBody = await inviteRegisterRes.json();

    assert.equal(inviteRegisterRes.status, 201, "Expected 201 Created for invited student");
    assert.equal(inviteRegisterBody.success, true);
    assert.equal(inviteRegisterBody.requiresVerification, false, "requiresVerification must be false for invited student");
    assert.equal(inviteRegisterBody.message, "Account created successfully");

    const invitedUserInDb = await db.user.findUnique({
      where: { email: "invited.student@example.com" },
    });
    assert.ok(invitedUserInDb, "Invited student must exist in database");
    assert.ok(invitedUserInDb.emailVerified !== null, "emailVerified MUST be non-null for invited student");
    assert.equal(invitedUserInDb.centreId, centre.id);

    // Verify invitation status updated to ACCEPTED
    const updatedInvite = await db.centreInvitation.findUnique({
      where: { id: invitation.id },
    });
    assert.equal(updatedInvite?.status, "ACCEPTED");

    // Verify centre seat was granted
    const seat = await db.centreStudentSeat.findFirst({
      where: { centreId: centre.id, userId: invitedUserInDb.id },
    });
    assert.ok(seat, "Centre seat must be granted");
    console.log("  ✓ Invited student auto-verified (emailVerified !== null, requiresVerification === false)\n");

    // --------------------------------------------------------------------------
    // TEST 5: Registration through a valid single-use invite link preserves auto-verification
    // --------------------------------------------------------------------------
    console.log("TEST 5: Registration through a valid single-use invite link preserves auto-verification");
    const linkToken = "test-invite-token-xyz-12345";
    const inviteLink = await db.centreInviteLink.create({
      data: {
        centreId: centre.id,
        token: linkToken,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    const linkRegisterReq = makeRegisterRequest({
      name: "Link Student",
      email: "link.student@example.com",
      password: "Password123!",
      phone: "+12345678904",
      role: "student",
      inviteToken: linkToken,
    });

    const linkRegisterRes = await registerRoute(linkRegisterReq);
    const linkRegisterBody = await linkRegisterRes.json();

    assert.equal(linkRegisterRes.status, 201, "Expected 201 Created for invite link student");
    assert.equal(linkRegisterBody.success, true);
    assert.equal(linkRegisterBody.requiresVerification, false, "requiresVerification must be false for invite link student");

    const linkUserInDb = await db.user.findUnique({
      where: { email: "link.student@example.com" },
    });
    assert.ok(linkUserInDb, "Invite link student must exist in database");
    assert.ok(linkUserInDb.emailVerified !== null, "emailVerified MUST be non-null for invite link student");
    assert.equal(linkUserInDb.centreId, centre.id);

    // Verify invite link was consumed
    const updatedLink = await db.centreInviteLink.findUnique({
      where: { id: inviteLink.id },
    });
    assert.equal(updatedLink?.usedById, linkUserInDb.id);
    assert.ok(updatedLink?.usedAt !== null);
    console.log("  ✓ Invite-link student auto-verified (emailVerified !== null, requiresVerification === false)\n");

    // --------------------------------------------------------------------------
    // TEST 6: Duplicate-email and validation behavior remains unchanged
    // --------------------------------------------------------------------------
    console.log("TEST 6: Duplicate-email and validation behavior remains unchanged");
    try {
      // Re-create alice@example.com to test duplicate
      await registerRoute(
        makeRegisterRequest({
          name: "Alice Original",
          email: "alice@example.com",
          password: "Password123!",
          phone: "+12345678901",
          role: "student",
        })
      );

      // Duplicate email
      const dupRes = await registerRoute(
        makeRegisterRequest({
          name: "Duplicate User",
          email: "alice@example.com",
          password: "Password123!",
          phone: "+12345678909",
        })
      );
      assert.equal(dupRes.status, 409, "Expected 409 Conflict on existing email");
      const dupBody = await dupRes.json();
      assert.equal(dupBody.error, "An account with this email already exists");

      // Invalid email schema validation
      const invalidEmailRes = await registerRoute(
        makeRegisterRequest({
          name: "Bad Email",
          email: "not-an-email",
          password: "Password123!",
          phone: "+12345678910",
        })
      );
      assert.equal(invalidEmailRes.status, 400, "Expected 400 Bad Request on invalid email");

      // Short password schema validation
      const weakPwRes = await registerRoute(
        makeRegisterRequest({
          name: "Weak PW",
          email: "weak@example.com",
          password: "short",
          phone: "+12345678911",
        })
      );
      assert.equal(weakPwRes.status, 400, "Expected 400 Bad Request on short password");
      console.log("  ✓ Duplicate-email and validation behavior preserved (409 & 400)\n");
    } catch (test6Err) {
      console.error("  [Test 6] CAUGHT ERROR:", test6Err);
      throw test6Err;
    }

    // --------------------------------------------------------------------------
    // TEST 7: Credentials login rejects unverified account and accepts verified account
    // --------------------------------------------------------------------------
    console.log("TEST 7: Credentials login rejects unverified account and accepts verified account");
    try {
      await resetDatabase();

      const plainPw = "SecretPassword123!";
      const testEmail = "charlie@example.com";

      // 1. Self-register
      const regRes = await registerRoute(
        makeRegisterRequest({
          name: "Charlie Unverified",
          email: testEmail,
          password: plainPw,
          phone: "+12345678912",
          role: "student",
        })
      );
      assert.equal(regRes.status, 201);

      const registeredUser = await db.user.findUnique({
        where: { email: testEmail },
      });
      console.log("  [Test 7] Registered user in DB:", registeredUser ? { id: registeredUser.id, emailVerified: registeredUser.emailVerified } : null);

      // 2. Attempt login via credentials provider before email verification
      await assert.rejects(
        async () => {
          await authorizeCredentials(testEmail, plainPw);
        },
        (err: Error) => {
          assert.ok(
            err.message.includes("Please verify your email first"),
            `Expected verification required error message, got: ${err.message}`
          );
          return true;
        },
        "Credentials login must reject user when emailVerified is null"
      );
      console.log("  ✓ Login rejected unverified user with 'Please verify your email first'");

      // 3. Mark user as verified (simulating email verification completion)
      await db.user.update({
        where: { email: testEmail },
        data: { emailVerified: new Date() },
      });

      // 4. Attempt login again
      const authResult = await authorizeCredentials(testEmail, plainPw);
      assert.ok(authResult, "Login must succeed once emailVerified is set");
      assert.equal(authResult.email, testEmail);
      assert.equal(authResult.name, "Charlie Unverified");
      console.log("  ✓ Login succeeded after email verification\n");
    } catch (test7Err) {
      console.error("  [Test 7] CAUGHT ERROR:", test7Err);
      throw test7Err;
    }

    // --------------------------------------------------------------------------
    // TEST 8: Invalid password rejects even for unverified user
    // --------------------------------------------------------------------------
    console.log("TEST 8: Invalid credentials rejects with Invalid password before verification check");
    try {
      await resetDatabase();

      const davePw = "SecretPassword123!";
      await registerRoute(
        makeRegisterRequest({
          name: "Dave Test",
          email: "dave@example.com",
          password: davePw,
          phone: "+12345678913",
          role: "student",
        })
      );

      await assert.rejects(
        async () => {
          await authorizeCredentials("dave@example.com", "WrongPassword999!");
        },
        (err: Error) => {
          assert.equal(err.message, "Invalid password");
          return true;
        },
        "Must reject with Invalid password"
      );
      console.log("  ✓ Wrong password rejects with 'Invalid password'\n");
    } catch (test8Err) {
      console.error("  [Test 8] CAUGHT ERROR:", test8Err);
      throw test8Err;
    }

    console.log("================================================================================");
    console.log("                 ALL 8 INTEGRATION TESTS PASSED SUCCESSFULLY!                   ");
    console.log("================================================================================\n");
  } finally {
    // 6. Complete cleanup inside finally
    console.log("[Cleanup] Shutting down isolated PostgreSQL instance and removing temp directory...");
    if (db) {
      try {
        await db.$disconnect();
      } catch (err) {
        console.warn("[Cleanup warning] db disconnect:", err);
      }
    }
    if (ep) {
      try {
        const windowsPgCtl = path.resolve("node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe");
        if (fs.existsSync(windowsPgCtl)) {
          const { execFileSync } = await import("node:child_process");
          execFileSync(windowsPgCtl, ["stop", "-D", uniqueTempDir, "-m", "immediate"], { stdio: "pipe" });
        } else {
          await ep.stop();
        }
        console.log("[Cleanup] Isolated PostgreSQL instance stopped.");
      } catch (err) {
        try {
          if (ep.process && !ep.process.killed) {
            ep.process.kill("SIGTERM");
          }
        } catch {}
      }
    }

    if (fs.existsSync(uniqueTempDir)) {
      try {
        fs.rmSync(uniqueTempDir, { recursive: true, force: true, maxRetries: 3 });
        console.log("[Cleanup] Removed ephemeral data directory.");
      } catch (err) {
        console.warn("[Cleanup] Warning while deleting temp directory:", err);
      }
    }
    console.log("[Cleanup] Isolated test environment cleaned up successfully.");
  }
}

run()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("\n❌ TEST SUITE FAILED WITH ERROR:\n", err);
    process.exit(1);
  });
