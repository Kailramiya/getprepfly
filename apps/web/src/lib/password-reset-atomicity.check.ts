/**
 * FIX 9.2 — STRICTLY ISOLATED INTEGRATION SUITE
 * ATOMIC PASSWORD RESET TOKEN CONSUMPTION & TOKEN-READ RACE PROOF
 *
 * Verifies:
 * 1. Dedicated ephemeral PostgreSQL server on dedicated port (54338) with unique temp data directory.
 * 2. Fail-safe rejection if port is occupied (never reuses existing server).
 * 3. Pre-migration verification of server target, host, port, database, user, and normalized exact data directory match.
 * 4. Non-destructive schema push (without --accept-data-loss).
 * 5. Full try/finally lifecycle for embedded PostgreSQL initialization, startup, and cleanup without error masking.
 * 6. Test 5 Token-Read Concurrency Seam: both transactions demonstrably read the same valid reset token
 *    before either executes conditional deleteMany, proving the token-read race condition.
 * 7. Valid token resets password, sets activeSessionId: null, and consumes token.
 * 8. Expired token is rejected (HTTP 400) and cleaned up; password unchanged.
 * 9. Invalid/nonexistent token is rejected (HTTP 400).
 * 10. Reusing an already-consumed token is rejected (HTTP 400).
 * 11. Password update failure triggers full transaction rollback (token remains unconsumed and usable on retry).
 * 12. Non-existent user rolls back token consumption and returns HTTP 400 without leaking account existence.
 * 13. Schema validation and password policy enforcement.
 *
 * SAFETY GUARANTEES:
 * - Runs exclusively against fresh isolated local PostgreSQL instance on 127.0.0.1:54338.
 * - Strict assertion prevents running against any remote Neon / Supabase instance.
 */

import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execSync, execFileSync } from "node:child_process";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";
import { Client as PgClient } from "pg";
import bcrypt from "bcryptjs";

const LOCAL_PG_PORT = process.env.TEST_PG_PORT ? parseInt(process.env.TEST_PG_PORT, 10) : 54338;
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
function makeResetRequest(body: unknown, ip?: string): NextRequest {
  const clientIp = ip || `192.168.10.${ipCounter++}`;
  return new NextRequest("http://localhost:3000/api/auth/reset-password", {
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
  console.log("    FIX 9.2 — STRICTLY ISOLATED PASSWORD RESET ATOMICITY & RACE PROOF SUITE     ");
  console.log("================================================================================\n");

  const uniqueTempDir = path.join(os.tmpdir(), `pte-pw-reset-pg-${Date.now()}-${process.pid}`);
  let ep: any = null;
  let db: PrismaClient | null = null;
  let originalTransaction: any = null;
  let postTokenReadHook: (() => Promise<void>) | null = null;
  let setPasswordUpdateFailureHook: ((hook: (() => void) | null) => void) | null = null;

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
      `Target PostgreSQL data directory (${target.datadir}) must exactly equal isolated temporary directory (${uniqueTempDir})`
    );
    console.log("[Setup] Target verification passed (exact normalized path match). Proceeding with schema sync.\n");

    // 4. Push schema to isolated database without destructive --accept-data-loss flag
    console.log("[Setup] Syncing Prisma schema to isolated PostgreSQL instance...");
    execSync("npx prisma db push --schema apps/web/prisma/schema.prisma --skip-generate", {
      env: { ...process.env, DATABASE_URL: EXPECTED_LOCAL_URL, DIRECT_URL: EXPECTED_LOCAL_URL },
      stdio: "pipe",
    });
    console.log("[Setup] Schema successfully synced to isolated PostgreSQL.\n");

    const { db: appDb } = await import("@/lib/db");
    db = appDb;

    // Wrap db.$transaction to allow the Test 5 post-token-read synchronization seam
    originalTransaction = db.$transaction.bind(db);
    (db as any).$transaction = async function (action: any, ...args: any[]) {
      if (typeof action === "function") {
        return originalTransaction(async (tx: any) => {
          const originalFindUnique = tx.passwordResetToken.findUnique.bind(tx.passwordResetToken);
          tx.passwordResetToken.findUnique = async (...fArgs: any[]) => {
            const tokenRecord = await originalFindUnique(...fArgs);
            if (tokenRecord && postTokenReadHook) {
              await postTokenReadHook();
            }
            return tokenRecord;
          };
          return action(tx);
        }, ...args);
      }
      return originalTransaction(action, ...args);
    };

    // Import route handler and test seam hook
    const authUtils = await import("@/lib/auth-utils");
    setPasswordUpdateFailureHook = authUtils.__setPasswordUpdateFailureHook;
    const resetRoute = await import("@/app/api/auth/reset-password/route");
    const resetPasswordHandler = resetRoute.POST;

    const cleanDatabase = async () => {
      postTokenReadHook = null;
      if (setPasswordUpdateFailureHook) {
        setPasswordUpdateFailureHook(null);
      }
      await db!.passwordResetToken.deleteMany({});
      await db!.user.deleteMany({});
    };

    // --------------------------------------------------------------------------
    // TEST 1: Valid token resets password and invalidates sessions
    // --------------------------------------------------------------------------
    console.log("[Test 1] Valid token resets password, sets activeSessionId: null, and consumes token...");
    await cleanDatabase();

    const user1OldHash = await bcrypt.hash("OldPassword123!", 10);
    const user1 = await db.user.create({
      data: {
        email: "student1@example.com",
        name: "Student One",
        passwordHash: user1OldHash,
        activeSessionId: "session-abc-123",
      },
    });

    const token1 = "valid-token-uuid-1";
    await db.passwordResetToken.create({
      data: {
        email: user1.email!,
        token: token1,
        expiresAt: new Date(Date.now() + 3600 * 1000), // +1 hour
      },
    });

    const res1 = await resetPasswordHandler(
      makeResetRequest({ token: token1, password: "NewPassword123!" })
    );
    const json1 = await res1.json();
    assert.equal(res1.status, 200, `Expected 200 but got ${res1.status}: ${JSON.stringify(json1)}`);
    assert.equal(json1.success, true);

    // Verify token was deleted
    const tokenInDb1 = await db.passwordResetToken.findUnique({ where: { token: token1 } });
    assert.equal(tokenInDb1, null, "Expected token to be consumed from DB");

    // Verify user password was updated and activeSessionId nulled
    const updatedUser1 = await db.user.findUnique({ where: { id: user1.id } });
    assert.equal(updatedUser1?.activeSessionId, null, "Expected activeSessionId to be set to null");
    assert.ok(
      await bcrypt.compare("NewPassword123!", updatedUser1!.passwordHash!),
      "Expected new password hash to match NewPassword123!"
    );
    assert.ok(
      !(await bcrypt.compare("OldPassword123!", updatedUser1!.passwordHash!)),
      "Expected old password hash to no longer match"
    );
    console.log("  -> Passed: Valid token successfully consumed, password updated, and sessions invalidated.\n");

    // --------------------------------------------------------------------------
    // TEST 2: Expired token is rejected with 400 and cleaned up
    // --------------------------------------------------------------------------
    console.log("[Test 2] Expired reset token is rejected with HTTP 400 and cleaned up...");
    await cleanDatabase();

    const user2OldHash = await bcrypt.hash("OldPassword123!", 10);
    const user2 = await db.user.create({
      data: {
        email: "student2@example.com",
        name: "Student Two",
        passwordHash: user2OldHash,
        activeSessionId: "session-active-2",
      },
    });

    const token2 = "expired-token-uuid-2";
    await db.passwordResetToken.create({
      data: {
        email: user2.email!,
        token: token2,
        expiresAt: new Date(Date.now() - 3600 * 1000), // -1 hour (expired)
      },
    });

    const res2 = await resetPasswordHandler(
      makeResetRequest({ token: token2, password: "NewPassword123!" })
    );
    const json2 = await res2.json();
    assert.equal(res2.status, 400);
    assert.equal(json2.success, false);
    assert.match(json2.error, /expired/i);

    // Token was cleaned up
    const tokenInDb2 = await db.passwordResetToken.findUnique({ where: { token: token2 } });
    assert.equal(tokenInDb2, null, "Expected expired token to be cleaned up");

    // User password unchanged
    const userInDb2 = await db.user.findUnique({ where: { id: user2.id } });
    assert.equal(userInDb2?.activeSessionId, "session-active-2");
    assert.ok(await bcrypt.compare("OldPassword123!", userInDb2!.passwordHash!));
    console.log("  -> Passed: Expired token safely rejected without modifying password.\n");

    // --------------------------------------------------------------------------
    // TEST 3: Invalid / non-existent token is rejected with 400
    // --------------------------------------------------------------------------
    console.log("[Test 3] Non-existent reset token returns HTTP 400...");
    await cleanDatabase();

    const res3 = await resetPasswordHandler(
      makeResetRequest({ token: "non-existent-token", password: "NewPassword123!" })
    );
    const json3 = await res3.json();
    assert.equal(res3.status, 400);
    assert.equal(json3.success, false);
    assert.equal(json3.error, "Invalid or expired reset link");
    console.log("  -> Passed: Non-existent token cleanly rejected.\n");

    // --------------------------------------------------------------------------
    // TEST 4: Token cannot be reused (replay attack)
    // --------------------------------------------------------------------------
    console.log("[Test 4] Token reuse (replay attack) is rejected with HTTP 400...");
    await cleanDatabase();

    const user4 = await db.user.create({
      data: {
        email: "student4@example.com",
        name: "Student Four",
        passwordHash: await bcrypt.hash("Pass12345!", 10),
      },
    });

    const token4 = "single-use-token-4";
    await db.passwordResetToken.create({
      data: {
        email: user4.email!,
        token: token4,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      },
    });

    // First use: 200 OK
    const res4a = await resetPasswordHandler(
      makeResetRequest({ token: token4, password: "FirstPassword1!" })
    );
    assert.equal(res4a.status, 200);

    // Second use: 400 Invalid or expired reset link
    const res4b = await resetPasswordHandler(
      makeResetRequest({ token: token4, password: "SecondPassword2!" })
    );
    const json4b = await res4b.json();
    assert.equal(res4b.status, 400);
    assert.equal(json4b.error, "Invalid or expired reset link");

    // Password must remain FirstPassword1!
    const userInDb4 = await db.user.findUnique({ where: { id: user4.id } });
    assert.ok(await bcrypt.compare("FirstPassword1!", userInDb4!.passwordHash!));
    assert.ok(!(await bcrypt.compare("SecondPassword2!", userInDb4!.passwordHash!)));
    console.log("  -> Passed: Replayed token rejected; second password rejected.\n");

    // --------------------------------------------------------------------------
    // TEST 5: Concurrent requests racing for the same token with synchronization barrier
    //         PROVES: Both transactions read the same valid reset token BEFORE either executes deleteMany
    // --------------------------------------------------------------------------
    console.log("[Test 5] Concurrent requests racing for same token (proving token-read race seam)...");
    await cleanDatabase();

    const user5InitialHash = await bcrypt.hash("InitialPassword123!", 10);
    const user5 = await db.user.create({
      data: {
        email: "student5@example.com",
        name: "Student Five",
        passwordHash: user5InitialHash,
        activeSessionId: "active-session-5",
      },
    });

    const token5 = "race-token-uuid-5";
    await db.passwordResetToken.create({
      data: {
        email: user5.email!,
        token: token5,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      },
    });

    // Synchronization barrier: pauses both transactions after each successfully reads the valid token
    // via tx.passwordResetToken.findUnique, and before either transaction calls tx.passwordResetToken.deleteMany.
    let tokenReadCount = 0;
    let releaseBarrier: () => void = () => {};
    const barrierGate = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    postTokenReadHook = async () => {
      tokenReadCount++;
      if (tokenReadCount === 2) {
        // Both transactions have now read the token! Release both simultaneously to race for deleteMany.
        releaseBarrier();
      } else {
        await barrierGate;
      }
    };

    const reqA = makeResetRequest({ token: token5, password: "PasswordA123!" }, "192.168.10.101");
    const reqB = makeResetRequest({ token: token5, password: "PasswordB123!" }, "192.168.10.102");

    // Execute concurrently under token-read barrier synchronization
    const [resA, resB] = await Promise.all([
      resetPasswordHandler(reqA),
      resetPasswordHandler(reqB),
    ]);

    // Reset seam hook immediately
    postTokenReadHook = null;

    // Prove that both transactions reached the post-read point
    assert.equal(
      tokenReadCount,
      2,
      `Expected exactly 2 transactions to read the valid reset token before consumption, but saw ${tokenReadCount}`
    );

    const statuses = [resA.status, resB.status].sort();
    assert.deepEqual(
      statuses,
      [200, 400],
      `Expected exactly one 200 and one 400, but got: [${resA.status}, ${resB.status}]`
    );

    const winnerRes = resA.status === 200 ? resA : resB;
    const loserRes = resA.status === 400 ? resA : resB;
    const winnerPassword = resA.status === 200 ? "PasswordA123!" : "PasswordB123!";
    const loserPassword = resA.status === 200 ? "PasswordB123!" : "PasswordA123!";

    const loserJson = await loserRes.json();
    assert.equal(loserJson.success, false);
    assert.equal(loserJson.error, "Invalid or expired reset link");

    // Token must be consumed
    const tokenInDb5 = await db.passwordResetToken.findUnique({ where: { token: token5 } });
    assert.equal(tokenInDb5, null, "Expected race token to be consumed exactly once");

    // User's password must match winner, NOT loser
    const userInDb5 = await db.user.findUnique({ where: { id: user5.id } });
    assert.equal(userInDb5?.activeSessionId, null, "Expected activeSessionId to be nulled");
    assert.ok(
      await bcrypt.compare(winnerPassword, userInDb5!.passwordHash!),
      `Expected winner password (${winnerPassword}) to be stored`
    );
    assert.ok(
      !(await bcrypt.compare(loserPassword, userInDb5!.passwordHash!)),
      `Expected loser password (${loserPassword}) NOT to overwrite`
    );
    console.log("  -> Passed: Both transactions confirmed reading the token; winner atomically consumed it; loser rejected.\n");

    // --------------------------------------------------------------------------
    // TEST 6: Password update failure rolls back token consumption
    // --------------------------------------------------------------------------
    console.log("[Test 6] Password update failure triggers full rollback (token remains valid)...");
    await cleanDatabase();

    const user6OriginalHash = await bcrypt.hash("OriginalPass6!", 10);
    const user6 = await db.user.create({
      data: {
        email: "student6@example.com",
        name: "Student Six",
        passwordHash: user6OriginalHash,
        activeSessionId: "session-6",
      },
    });

    const token6 = "rollback-token-6";
    await db.passwordResetToken.create({
      data: {
        email: user6.email!,
        token: token6,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      },
    });

    // Inject failure hook
    setPasswordUpdateFailureHook!(() => {
      throw new Error("SIMULATED_DB_DISRUPTION");
    });

    const res6a = await resetPasswordHandler(
      makeResetRequest({ token: token6, password: "FailedAttemptPass1!" })
    );
    const json6a = await res6a.json();
    assert.equal(res6a.status, 500);
    assert.equal(json6a.success, false);
    assert.equal(json6a.error, "Failed to reset password. Please try again.");

    // Verify token was NOT consumed (transaction rolled back)
    const tokenInDb6a = await db.passwordResetToken.findUnique({ where: { token: token6 } });
    assert.ok(tokenInDb6a !== null, "Expected token to remain in DB after transaction rollback");

    // User password unchanged
    const userInDb6a = await db.user.findUnique({ where: { id: user6.id } });
    assert.equal(userInDb6a?.passwordHash, user6OriginalHash);

    // Clear failure hook and retry with the SAME token
    setPasswordUpdateFailureHook!(null);
    const res6b = await resetPasswordHandler(
      makeResetRequest({ token: token6, password: "SuccessfulRetryPass1!" })
    );
    const json6b = await res6b.json();
    assert.equal(res6b.status, 200);
    assert.equal(json6b.success, true);

    // Verify token is now consumed
    const tokenInDb6b = await db.passwordResetToken.findUnique({ where: { token: token6 } });
    assert.equal(tokenInDb6b, null, "Expected token to be consumed on retry");

    // Verify password is now updated
    const userInDb6b = await db.user.findUnique({ where: { id: user6.id } });
    assert.ok(await bcrypt.compare("SuccessfulRetryPass1!", userInDb6b!.passwordHash!));
    console.log("  -> Passed: Rollback preserved token on error; subsequent retry succeeded.\n");

    // --------------------------------------------------------------------------
    // TEST 7: Missing user rolls back token consumption & returns 400 without leaking account absence
    // --------------------------------------------------------------------------
    console.log("[Test 7] Missing user rolls back token & returns generic 400 (no account enumeration)...");
    await cleanDatabase();

    const token7 = "orphan-token-7";
    await db.passwordResetToken.create({
      data: {
        email: "nonexistent-user@example.com",
        token: token7,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      },
    });

    const res7 = await resetPasswordHandler(
      makeResetRequest({ token: token7, password: "NewValidPassword1!" })
    );
    const json7 = await res7.json();

    // Must be 400, NOT 404 (prevent user enumeration)
    assert.equal(res7.status, 400);
    assert.equal(json7.success, false);
    assert.equal(json7.error, "Invalid or expired reset link");

    // Token must NOT be consumed
    const tokenInDb7 = await db.passwordResetToken.findUnique({ where: { token: token7 } });
    assert.ok(tokenInDb7 !== null, "Expected token to remain unconsumed when user not found");
    console.log("  -> Passed: Missing user returns 400 generic error and rolls back token.\n");

    // --------------------------------------------------------------------------
    // TEST 8: Schema validation and password policy
    // --------------------------------------------------------------------------
    console.log("[Test 8] Request schema and password policy validations...");
    await cleanDatabase();

    // 8a. Empty token
    const res8a = await resetPasswordHandler(
      makeResetRequest({ token: "", password: "ValidPassword123!" })
    );
    assert.equal(res8a.status, 400);
    const json8a = await res8a.json();
    assert.match(json8a.error, /token/i);

    // 8b. Short password (< 8 chars)
    const res8b = await resetPasswordHandler(
      makeResetRequest({ token: "token-abc", password: "Short1" })
    );
    assert.equal(res8b.status, 400);
    const json8b = await res8b.json();
    assert.match(json8b.error, /8 characters/i);

    // 8c. Password with no numbers
    const res8c = await resetPasswordHandler(
      makeResetRequest({ token: "token-abc", password: "NoNumbersHere!" })
    );
    assert.equal(res8c.status, 400);
    const json8c = await res8c.json();
    assert.match(json8c.error, /number/i);

    // 8d. Password with no letters
    const res8d = await resetPasswordHandler(
      makeResetRequest({ token: "token-abc", password: "1234567890!" })
    );
    assert.equal(res8d.status, 400);
    const json8d = await res8d.json();
    assert.match(json8d.error, /letter/i);

    console.log("  -> Passed: Request body and password policy validations enforced.\n");

    console.log("================================================================================");
    console.log("    ALL FIX 9.2 TESTS PASSED SUCCESSFULLY!                                      ");
    console.log("================================================================================\n");
  } finally {
    console.log("[Cleanup] Shutting down isolated database and cleaning up ephemeral data...");
    postTokenReadHook = null;
    if (setPasswordUpdateFailureHook) {
      try {
        setPasswordUpdateFailureHook(null);
      } catch (err) {
        console.warn("[Cleanup warning] setPasswordUpdateFailureHook reset:", err);
      }
    }
    if (originalTransaction && db) {
      try {
        (db as any).$transaction = originalTransaction;
      } catch {}
    }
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
        console.log("[Cleanup] Temporary data directory deleted.");
      } catch (err) {
        console.warn("[Cleanup warning] temp dir removal:", err);
      }
    }
  }
}

run()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("Test failed with error:", err);
    process.exit(1);
  });
