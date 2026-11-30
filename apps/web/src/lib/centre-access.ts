import { Prisma } from "@prisma/client";
import { db } from "./db";

type DbClient = typeof db | Prisma.TransactionClient;

/**
 * Grant a 30-day (1 month) centre seat to a student.
 * Safe to call multiple times — updates expiry if seat already exists.
 * Centre admins must manually renew this each month.
 */
export async function grantCentreSeat(centreId: string, userId: string, client: DbClient = db): Promise<void> {
  const endDate = new Date();
  endDate.setDate(endDate.getDate() + 30);

  await client.centreStudentSeat.upsert({
    where: { centreId_userId: { centreId, userId } },
    create: { centreId, userId, endDate, status: "ACTIVE" },
    update: { endDate, status: "ACTIVE", startDate: new Date() },
  });
}

/**
 * Count active seats in use for a centre (for limit enforcement).
 */
export async function getCentreActiveSeats(centreId: string, client: DbClient = db): Promise<number> {
  return client.centreStudentSeat.count({
    where: { centreId, status: "ACTIVE", endDate: { gt: new Date() } },
  });
}

/**
 * Runs `fn` inside a transaction holding a Postgres advisory lock scoped to
 * this centre, so concurrent seat-granting requests for the same centre
 * (invite, import, bulk-renew, renew, registration) can't interleave between "how many
 * seats are free" and the write that consumes them — the TOCTOU race that
 * let two simultaneous requests both pass the limit check and both
 * succeed, exceeding maxStudents. All seat reads/writes inside `fn` must
 * use the transaction client it's given, not the top-level `db`.
 *
 * Supports passing an optional existingTx client to safely reuse an existing transaction.
 */
export async function withCentreSeatLock<T>(
  centreId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  existingTx?: Prisma.TransactionClient
): Promise<T> {
  if (existingTx) {
    await existingTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${centreId}))`;
    return fn(existingTx);
  }
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${centreId}))`;
      return fn(tx);
    },
    { maxWait: 10000, timeout: 15000 }
  );
}

/**
 * Runs `fn` inside a transaction holding both a student-level advisory lock
 * and a centre-level advisory lock, in a strict, consistent acquisition order:
 * 1. Student lock: pg_advisory_xact_lock(hashtext('student:' || userId))
 * 2. Centre lock: pg_advisory_xact_lock(hashtext(centreId))
 *
 * This serializes centre assignment by student ID across all centres, preventing
 * simultaneous cross-centre assignment races (e.g. two concurrent requests
 * joining different centres for the same student).
 *
 * Strict acquisition order (Student -> Centre) guarantees deadlock freedom.
 */
export async function withStudentAndCentreSeatLock<T>(
  userId: string,
  centreId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  existingTx?: Prisma.TransactionClient
): Promise<T> {
  if (existingTx) {
    await existingTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'student:' + userId}))`;
    return withCentreSeatLock(centreId, fn, existingTx);
  }
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'student:' + userId}))`;
      return withCentreSeatLock(centreId, fn, tx);
    },
    { maxWait: 10000, timeout: 15000 }
  );
}

export type RegistrationPreLockHook = (details: {
  invitationId?: string;
  centreId?: string;
  email: string;
}) => Promise<void> | void;

let registrationPreLockHook: RegistrationPreLockHook | null = null;

/**
 * Narrow test seam for integration tests to hook into registration
 * between initial invitation lookup and transaction-level revalidation.
 * Strictly disabled in production.
 */
export function __setRegistrationPreLockHook(hook: RegistrationPreLockHook | null) {
  if (process.env.NODE_ENV === "production") return;
  registrationPreLockHook = hook;
}

export async function __runRegistrationPreLockHook(details: {
  invitationId?: string;
  centreId?: string;
  email: string;
}) {
  if (process.env.NODE_ENV !== "production" && registrationPreLockHook) {
    await registrationPreLockHook(details);
  }
}

