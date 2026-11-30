/**
 * FIX 12 — STRICTLY ISOLATED INTEGRATION SUITE
 * CONCURRENCY-SAFE PASSWORD RESET TOKEN ISSUANCE
 *
 * Verifies:
 * 1. Dedicated ephemeral PostgreSQL server on dedicated port (54341) with unique temp data directory.
 * 2. Fail-safe rejection if port is occupied (never reuses existing server).
 * 3. Pre-migration verification of server target, host, port, database, user, and normalized exact data directory match.
 * 4. Non-destructive schema push (without --accept-data-loss).
 * 5. Full try/finally lifecycle for embedded PostgreSQL initialization, startup, and cleanup without error masking.
 * 6. Normal request creates exactly one token and dispatches reset email with token URL.
 * 7. Unknown email returns generic success response and creates no token in DB (anti-enumeration).
 * 8. Two concurrent requests for the same email leave exactly ONE valid token in the database.
 * 9. Prove which concurrent token survives: captures both tokens, asserts surviving token matches DB and can reset password, while superseded token is rejected.
 * 10. Email dispatch failure does not leave duplicate tokens and DB still contains exactly 1 token.
 * 11. Concurrent requests for different email addresses execute independently without cross-email interference.
 * 12. Rate limiting test seam asserts HTTP 429 returns error and does not create/replace reset tokens.
 *
 * SAFETY GUARANTEES:
 * - Runs exclusively against fresh isolated local PostgreSQL instance on 127.0.0.1:54341.
 * - Strict assertion prevents running against any remote Neon / Supabase instance.
 */

import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execSync, execFileSync } from "node:child_process";
import { NextRequest } from "next/server";
import { Client as PgClient } from "pg";
import bcrypt from "bcryptjs";

const LOCAL_PG_PORT = process.env.TEST_PG_PORT ? parseInt(process.env.TEST_PG_PORT, 10) : 54341;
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

function normalizePath(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

/**
 * Platform-appropriate check to verify whether a process with the given PID is actively running.
 * Uses process.kill(pid, 0) which tests for process existence without sending an actual terminating signal.
 * - A valid PID with successful process.kill(pid, 0) returns true (process is running).
 * - EPERM returns true (process exists and is running, but current user lacks signaling permission).
 * - ESRCH returns false (process does not exist / has exited).
 * - Any other error is treated conservatively as still alive / unconfirmed (returns true).
 * - A missing or invalid PID must not be treated as proof of process exit (returns true).
 */
function isProcessAlive(pid: number | undefined | null): boolean {
  if (!pid || typeof pid !== "number" || pid <= 0) {
    // Missing or invalid PID cannot be treated as proof of exit; return true (still alive / unconfirmed)
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err && err.code === "ESRCH") {
      return false;
    }
    // EPERM or any other error: treat conservatively as still alive / unconfirmed
    return true;
  }
}

function checkPortOccupied(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(800);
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

async function waitForPostgresReady(port: number, timeoutMs = 25000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const client = new PgClient({
        connectionString: EXPECTED_LOCAL_URL,
      });
      await client.connect();
      await client.query("SELECT 1;");
      await client.end();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`PostgreSQL did not become ready on port ${port} within ${timeoutMs}ms`);
}

async function run() {
  console.log("=== FIX 12: CONCURRENCY-SAFE PASSWORD RESET TOKEN TEST SUITE ===");

  const occupied = await checkPortOccupied(LOCAL_PG_PORT);
  if (occupied) {
    throw new Error(
      `ABORT: Port ${LOCAL_PG_PORT} is already occupied by an existing process. Refusing to reuse foreign server.`
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "prepfly-pg-fix12-"));
  console.log(`Created isolated PostgreSQL data directory at: ${tempDir}`);

  let pgInstance: any = null;
  let prisma: any = null;
  let authUtils: any = null;
  let emailModule: any = null;
  let rateLimitModule: any = null;
  let POST_forgotPassword: any = null;
  let POST_resetPassword: any = null;

  let runError: any = null;

  try {
    const { default: EmbeddedPostgres } = await import("embedded-postgres");
    pgInstance = new EmbeddedPostgres({
      port: LOCAL_PG_PORT,
      user: "postgres",
      password: "password",
      databaseDir: tempDir,
      persistent: false,
    });

    console.log("Initialising and starting isolated ephemeral PostgreSQL...");
    await pgInstance.initialise();
    await pgInstance.start();
    await waitForPostgresReady(LOCAL_PG_PORT);
    console.log("PostgreSQL started successfully.");

    // Verify exact server identity
    const verifyClient = new PgClient({ connectionString: EXPECTED_LOCAL_URL });
    await verifyClient.connect();
    const portRes = await verifyClient.query("SHOW port;");
    const dbRes = await verifyClient.query("SELECT current_database(), current_user;");
    const dataDirRes = await verifyClient.query("SHOW data_directory;");
    await verifyClient.end();

    const actualPort = parseInt(portRes.rows[0].port, 10);
    const actualDb = dbRes.rows[0].current_database;
    const actualUser = dbRes.rows[0].current_user;
    const actualDataDir = dataDirRes.rows[0].data_directory;

    assert.equal(actualPort, LOCAL_PG_PORT, "Connected port must match ephemeral test port");
    assert.equal(actualDb, "postgres", "Connected database must match ephemeral test database");
    assert.equal(actualUser, "postgres", "Connected user must match ephemeral test user");
    assert.equal(
      normalizePath(actualDataDir),
      normalizePath(tempDir),
      "Connected PostgreSQL instance data_directory MUST exactly match our temporary directory"
    );
    console.log("Connection target verified: isolated ephemeral PostgreSQL verified strictly.");

    // Push Prisma schema non-destructively
    console.log("Pushing database schema via Prisma...");
    execSync("npx --no-install prisma db push --schema apps/web/prisma/schema.prisma --skip-generate", {
      stdio: "pipe",
      env: {
        ...process.env,
        DATABASE_URL: EXPECTED_LOCAL_URL,
        DIRECT_URL: EXPECTED_LOCAL_URL,
      },
    });
    console.log("Prisma schema pushed successfully.");

    // Dynamically import modules after DB and env are ready
    const dbModule = await import("./db");
    prisma = dbModule.db;
    authUtils = await import("./auth-utils");
    emailModule = await import("./email");
    rateLimitModule = await import("./rate-limit");
    const forgotRoute = await import("../app/api/auth/forgot-password/route");
    POST_forgotPassword = forgotRoute.POST;
    const resetRoute = await import("../app/api/auth/reset-password/route");
    POST_resetPassword = resetRoute.POST;

    // Clean initial state
    await prisma.passwordResetToken.deleteMany({});
    await prisma.user.deleteMany({});

    // ------------------------------------------------------------------------
    // TEST 1: Unknown email returns generic success and creates NO token (Anti-enumeration)
    // ------------------------------------------------------------------------
    console.log("\n[TEST 1] Testing unknown email request anti-enumeration...");
    const reqUnknown = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "unknown@example.com" }),
    });

    let sentEmails: any[] = [];
    emailModule.__setSendEmailMock((opts: any) => {
      sentEmails.push(opts);
      return Promise.resolve({ success: true, id: "mock-1" });
    });

    const resUnknown = await POST_forgotPassword(reqUnknown);
    assert.equal(resUnknown.status, 200, "Unknown email must return 200 generic success");
    const dataUnknown = await resUnknown.json();
    assert.equal(dataUnknown.success, true, "Must return generic success: true");

    const tokensUnknown = await prisma.passwordResetToken.findMany({
      where: { email: "unknown@example.com" },
    });
    assert.equal(tokensUnknown.length, 0, "No token should be created for unknown email");
    assert.equal(sentEmails.length, 0, "No email should be dispatched for unknown user");
    console.log("✓ TEST 1 PASSED: Unknown email properly masked, no token created, no email sent.");

    // ------------------------------------------------------------------------
    // TEST 2: Normal valid request creates exactly one token and dispatches email
    // ------------------------------------------------------------------------
    console.log("\n[TEST 2] Testing normal valid request creates token & dispatches email...");
    const testUser = await prisma.user.create({
      data: {
        email: "alice@example.com",
        name: "Alice Test",
        passwordHash: await bcrypt.hash("OldPassword123!", 4),
        role: "STUDENT",
      },
    });

    sentEmails = [];
    const reqNormal = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com" }),
    });

    const resNormal = await POST_forgotPassword(reqNormal);
    assert.equal(resNormal.status, 200);

    const aliceTokens = await prisma.passwordResetToken.findMany({
      where: { email: "alice@example.com" },
    });
    assert.equal(aliceTokens.length, 1, "Exactly one token must exist for alice");
    assert.equal(sentEmails.length, 1, "Exactly one email must be sent");
    assert.equal(sentEmails[0].to, "alice@example.com");
    assert.ok(
      sentEmails[0].html.includes(`/reset-password?token=${aliceTokens[0].token}`),
      "Reset email must contain URL with the generated reset token"
    );
    console.log("✓ TEST 2 PASSED: Token created and reset email dispatched with valid token URL.");

    // ------------------------------------------------------------------------
    // TEST 3: Deterministic Concurrency Test — Prove which token survives & superseded token rejected
    // ------------------------------------------------------------------------
    console.log("\n[TEST 3] Testing deterministic concurrent requests on same email with token capture...");
    // We synchronize two concurrent requests using authUtils.__setPasswordResetPreLockHook
    // Both requests generate tokens, both enter the hook before acquiring the advisory lock.
    const capturedTokens: string[] = [];
    let r1ReadyResolve: () => void;
    let r2ReadyResolve: () => void;
    let releaseGateResolve: () => void;

    const r1Ready = new Promise<void>((r) => {
      r1ReadyResolve = r;
    });
    const r2Ready = new Promise<void>((r) => {
      r2ReadyResolve = r;
    });
    const releaseGate = new Promise<void>((r) => {
      releaseGateResolve = r;
    });

    let invocationCount = 0;
    authUtils.__setPasswordResetPreLockHook(async (meta: { email: string; token: string }) => {
      if (meta.email !== "alice@example.com") return;
      invocationCount++;
      const currentCall = invocationCount;
      capturedTokens.push(meta.token);

      if (currentCall === 1) {
        r1ReadyResolve();
        await releaseGate;
      } else if (currentCall === 2) {
        r2ReadyResolve();
        await releaseGate;
      }
    });

    // Launch both requests concurrently
    const reqC1 = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "Alice@Example.com" }), // testing email case normalization too
    });
    const reqC2 = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com" }),
    });

    sentEmails = [];
    const promise1 = POST_forgotPassword(reqC1);
    const promise2 = POST_forgotPassword(reqC2);

    // Wait until both requests have generated their token and are waiting at the gate before the advisory lock
    await Promise.all([r1Ready, r2Ready]);
    assert.equal(capturedTokens.length, 2, "Both concurrent requests must have generated a token");
    assert.notEqual(capturedTokens[0], capturedTokens[1], "Tokens must be unique");

    // Release both requests to race for the advisory lock
    releaseGateResolve!();

    const [resC1, resC2] = await Promise.all([promise1, promise2]);
    assert.equal(resC1.status, 200);
    assert.equal(resC2.status, 200);

    // Reset hook
    authUtils.__setPasswordResetPreLockHook(null);

    // Check database state
    const remainingTokens = await prisma.passwordResetToken.findMany({
      where: { email: "alice@example.com" },
    });
    assert.equal(
      remainingTokens.length,
      1,
      "Exactly ONE token must exist in the database after concurrent requests"
    );

    const survivingDbToken = remainingTokens[0].token;
    assert.ok(
      capturedTokens.includes(survivingDbToken),
      "Surviving database token must match one of the two captured tokens"
    );

    const supersededToken = capturedTokens.find((t) => t !== survivingDbToken)!;
    assert.ok(supersededToken, "Must identify the superseded token");
    console.log(`Surviving token: ${survivingDbToken.slice(0, 8)}...`);
    console.log(`Superseded token: ${supersededToken.slice(0, 8)}...`);

    // Verify superseded token is rejected by reset-password route
    console.log("Verifying superseded token is rejected (HTTP 400)...");
    const reqResetSuperseded = new NextRequest("http://localhost:3000/api/auth/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: supersededToken,
        password: "NewPasswordFromSuperseded123!",
      }),
    });
    const resResetSuperseded = await POST_resetPassword(reqResetSuperseded);
    assert.equal(
      resResetSuperseded.status,
      400,
      "Superseded token must be rejected with 400 Bad Request"
    );

    // Verify surviving token successfully resets password
    console.log("Verifying surviving token succeeds in resetting password...");
    const reqResetSurviving = new NextRequest("http://localhost:3000/api/auth/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: survivingDbToken,
        password: "NewPasswordFromSurviving123!",
      }),
    });
    const resResetSurviving = await POST_resetPassword(reqResetSurviving);
    assert.equal(resResetSurviving.status, 200, "Surviving token must succeed with 200 OK");

    // Token must now be consumed
    const tokensAfterReset = await prisma.passwordResetToken.findMany({
      where: { email: "alice@example.com" },
    });
    assert.equal(tokensAfterReset.length, 0, "Token must be consumed upon reset");

    // Password must match the surviving reset password
    const updatedUser = await prisma.user.findUnique({ where: { id: testUser.id } });
    const isNewPasswordValid = await bcrypt.compare(
      "NewPasswordFromSurviving123!",
      updatedUser.passwordHash
    );
    assert.ok(isNewPasswordValid, "User password must match password set via surviving token");

    console.log("✓ TEST 3 PASSED: Exactly one token survived, superseded token was rejected, surviving token reset password.");

    // ------------------------------------------------------------------------
    // TEST 4: Email dispatch failure scenario does NOT corrupt tokens
    // ------------------------------------------------------------------------
    console.log("\n[TEST 4] Testing email dispatch failure preserves exactly 1 DB token without unhandled rejection...");
    // Simulate sendEmail rejecting / throwing
    emailModule.__setSendEmailMock(() => {
      return Promise.reject(new Error("Simulated SMTP network failure"));
    });

    const reqEmailFail = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com" }),
    });

    const resEmailFail = await POST_forgotPassword(reqEmailFail);
    assert.equal(
      resEmailFail.status,
      200,
      "Should return 200 generic message even if email dispatch fails in background"
    );

    const tokensAfterEmailFail = await prisma.passwordResetToken.findMany({
      where: { email: "alice@example.com" },
    });
    assert.equal(
      tokensAfterEmailFail.length,
      1,
      "Database must still have exactly 1 valid token even when email dispatch fails"
    );

    // Restore email mock
    emailModule.__setSendEmailMock(null);
    console.log("✓ TEST 4 PASSED: Email failure did not corrupt token state; exactly 1 token remains.");

    // ------------------------------------------------------------------------
    // TEST 5: Independent concurrent requests for DIFFERENT emails do not block each other
    // ------------------------------------------------------------------------
    console.log("\n[TEST 5] Testing concurrent requests for different emails...");
    await prisma.user.create({
      data: {
        email: "bob@example.com",
        name: "Bob Test",
        passwordHash: await bcrypt.hash("PasswordBob123!", 4),
        role: "STUDENT",
      },
    });

    const reqDiffA = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@example.com" }),
    });
    const reqDiffB = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "bob@example.com" }),
    });

    const [resDiffA, resDiffB] = await Promise.all([
      POST_forgotPassword(reqDiffA),
      POST_forgotPassword(reqDiffB),
    ]);
    assert.equal(resDiffA.status, 200);
    assert.equal(resDiffB.status, 200);

    const aliceTokensDiff = await prisma.passwordResetToken.findMany({
      where: { email: "alice@example.com" },
    });
    const bobTokensDiff = await prisma.passwordResetToken.findMany({
      where: { email: "bob@example.com" },
    });
    assert.equal(aliceTokensDiff.length, 1, "Alice should have exactly 1 token");
    assert.equal(bobTokensDiff.length, 1, "Bob should have exactly 1 token");
    assert.notEqual(aliceTokensDiff[0].token, bobTokensDiff[0].token);
    console.log("✓ TEST 5 PASSED: Concurrent requests for different emails executed independently.");

    // ------------------------------------------------------------------------
    // TEST 6: Rate Limiting & Input Validation
    // ------------------------------------------------------------------------
    console.log("\n[TEST 6] Testing rate limiting via rate-limit test seam...");
    // Clear tokens for bob
    await prisma.passwordResetToken.deleteMany({ where: { email: "bob@example.com" } });

    // Set rate limit override to simulate 429
    rateLimitModule.__setRateLimitOverrideHook((action: string, ip: string) => {
      assert.equal(action, "auth");
      const { NextResponse } = require("next/server");
      return NextResponse.json(
        { error: "Too many requests. Please try again later." },
        { status: 429, headers: { "Retry-After": "60" } }
      );
    });

    const reqRateLimited = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "bob@example.com" }),
    });

    const resRateLimited = await POST_forgotPassword(reqRateLimited);
    assert.equal(resRateLimited.status, 429, "Rate limited request must return 429");
    const bobTokensAfterRateLimit = await prisma.passwordResetToken.findMany({
      where: { email: "bob@example.com" },
    });
    assert.equal(
      bobTokensAfterRateLimit.length,
      0,
      "Rate limited request must not create or replace any tokens"
    );

    // Reset rate limit seam
    rateLimitModule.__setRateLimitOverrideHook(null);
    console.log("✓ TEST 6 PASSED: Rate limit properly enforced and blocked token mutation.");

    // ------------------------------------------------------------------------
    // TEST 7: Malformed payload handling
    // ------------------------------------------------------------------------
    console.log("\n[TEST 7] Testing invalid JSON and missing/empty email inputs...");
    const reqInvalidJson = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not-json{",
    });
    const resInvalidJson = await POST_forgotPassword(reqInvalidJson);
    assert.equal(resInvalidJson.status, 400);

    const reqMissingEmail = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "" }),
    });
    const resMissingEmail = await POST_forgotPassword(reqMissingEmail);
    assert.equal(resMissingEmail.status, 400);
    const missingEmailData = await resMissingEmail.json();
    assert.equal(missingEmailData.error, "Email is required");

    const reqNullEmail = new NextRequest("http://localhost:3000/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const resNullEmail = await POST_forgotPassword(reqNullEmail);
    assert.equal(resNullEmail.status, 400);
    console.log("✓ TEST 7 PASSED: Malformed and missing email payloads correctly rejected with 400.");

    console.log("\n=======================================================");
    console.log("ALL FIX 12 INTEGRATION TESTS PASSED SUCCESSFULLY!");
    console.log("=======================================================\n");
  } catch (err) {
    runError = err;
  } finally {
    const cleanupErrors: any[] = [];

    // Reset any test hooks
    try {
      if (authUtils?.__setPasswordResetPreLockHook) {
        authUtils.__setPasswordResetPreLockHook(null);
      }
    } catch (e) {
      cleanupErrors.push(e);
    }
    try {
      if (emailModule?.__setSendEmailMock) {
        emailModule.__setSendEmailMock(null);
      }
    } catch (e) {
      cleanupErrors.push(e);
    }
    try {
      if (rateLimitModule?.__setRateLimitOverrideHook) {
        rateLimitModule.__setRateLimitOverrideHook(null);
      }
    } catch (e) {
      cleanupErrors.push(e);
    }

    if (prisma) {
      try {
        await prisma.$disconnect();
      } catch (err) {
        console.warn("Warning disconnecting Prisma:", err);
        cleanupErrors.push(err);
      }
    }

    let postgresConfirmedStopped = false;
    if (pgInstance) {
      try {
        console.log("Stopping isolated ephemeral PostgreSQL...");
        const pgPid = pgInstance.process?.pid;

        const windowsPgCtl = path.resolve("node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe");
        if (fs.existsSync(windowsPgCtl)) {
          try {
            execFileSync(windowsPgCtl, ["stop", "-D", tempDir, "-m", "immediate"], { stdio: "pipe" });
          } catch (stopErr) {
            console.warn("pg_ctl immediate stop failed, attempting fallback...", stopErr);
          }
        } else {
          try {
            await pgInstance.stop();
          } catch (stopErr) {
            console.warn("pgInstance.stop failed, attempting fallback...", stopErr);
          }
        }

        // Check both port occupancy and process aliveness.
        // If either the port is still occupied or the owned process is still running, attempt termination.
        let isPortActive = await checkPortOccupied(LOCAL_PG_PORT);
        let isProcAlive = isProcessAlive(pgPid);

        if ((isPortActive || isProcAlive) && pgPid) {
          console.warn(`PostgreSQL still active after stop command (portActive: ${isPortActive}, procAlive: ${isProcAlive}, pid: ${pgPid}). Invoking fallback termination...`);
          try {
            if (process.platform === "win32") {
              execSync(`taskkill /PID ${pgPid} /T /F`, { stdio: "pipe" });
            } else {
              process.kill(pgPid, "SIGKILL");
            }
          } catch (killErr) {
            console.warn("Fallback process termination encountered error:", killErr);
          }
        }

        // Wait and poll until BOTH:
        // 1. A valid owned PostgreSQL PID was available and that process has confirmed exited (isProcessAlive returns false).
        // 2. The test PostgreSQL port is no longer accepting connections.
        const waitExitStart = Date.now();
        const timeoutMs = 8000;
        let lastProcAlive = isProcessAlive(pgPid);
        let lastPortActive = await checkPortOccupied(LOCAL_PG_PORT);

        // A valid PID must be available to confirm process exit; missing PID cannot prove exit
        const hasValidPid = Boolean(pgPid && typeof pgPid === "number" && pgPid > 0);

        while (Date.now() - waitExitStart < timeoutMs) {
          lastPortActive = await checkPortOccupied(LOCAL_PG_PORT);
          lastProcAlive = isProcessAlive(pgPid);

          if (hasValidPid && !lastProcAlive && !lastPortActive) {
            postgresConfirmedStopped = true;
            break;
          }

          // If still alive after 2 seconds of polling, re-attempt termination
          if ((lastPortActive || lastProcAlive) && pgPid && (Date.now() - waitExitStart > 2000)) {
            try {
              if (process.platform === "win32") {
                execSync(`taskkill /PID ${pgPid} /T /F`, { stdio: "pipe" });
              } else {
                process.kill(pgPid, "SIGKILL");
              }
            } catch {}
          }

          await new Promise((r) => setTimeout(r, 150));
        }

        if (postgresConfirmedStopped) {
          // Give OS file handles a brief moment to release
          await new Promise((r) => setTimeout(r, 400));
          console.log(`Isolated PostgreSQL stopped and confirmed exited (pid: ${pgPid}, port: ${LOCAL_PG_PORT}).`);
        } else {
          const reason = !hasValidPid
            ? `Owned PostgreSQL PID was unavailable (${pgPid})`
            : `portActive: ${lastPortActive}, procAlive: ${lastProcAlive}`;
          const unconfirmedErr = new Error(
            `Cleanup warning: PostgreSQL process (pid: ${pgPid ?? "unknown"}, port: ${LOCAL_PG_PORT}) could not be confirmed stopped (${reason}).`
          );
          console.error(unconfirmedErr.message);
          cleanupErrors.push(unconfirmedErr);
        }
      } catch (err) {
        console.warn("Warning stopping PostgreSQL instance:", err);
        cleanupErrors.push(err);
      }
    } else {
      // No PostgreSQL instance was created / started (e.g. failure before ep initialization)
      postgresConfirmedStopped = true;
    }

    if (tempDir && fs.existsSync(tempDir)) {
      if (postgresConfirmedStopped) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
          console.log("Temporary PostgreSQL directory cleaned up successfully.");
        } catch (err) {
          console.warn("Warning cleaning up temp directory:", err);
          cleanupErrors.push(err);
        }
      } else {
        const skipRemovalMsg = `Cleanup warning: Skipping deletion of data directory ${tempDir} because PostgreSQL process shutdown was not confirmed.`;
        console.warn(skipRemovalMsg);
        cleanupErrors.push(new Error(skipRemovalMsg));
      }
    }

    // Preserve original test failure rather than masking it with cleanup errors
    if (runError) {
      if (cleanupErrors.length > 0) {
        console.error("Additional cleanup errors occurred after primary test failure:", cleanupErrors);
      }
      throw runError;
    }

    if (cleanupErrors.length > 0) {
      throw cleanupErrors[0];
    }
  }
}

run().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
