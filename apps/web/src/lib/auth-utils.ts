import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { authOptions } from "./auth";

export async function getSession() {
  return getServerSession(authOptions);
}

type SessionUser = {
  id: string;
  name?: string | null;
  email?: string | null;
  role: string;
  centreId?: string | null;
};

let testUserOverride: SessionUser | null = null;
const testUserStorage = new AsyncLocalStorage<SessionUser>();

let passwordUpdateFailureHook: (() => void) | null = null;

/**
 * Narrow test seam for integration tests to inject an intentional failure during password update.
 * Strictly disabled when NODE_ENV is production.
 */
export function __setPasswordUpdateFailureHook(hook: (() => void) | null) {
  if (process.env.NODE_ENV === "production") return;
  passwordUpdateFailureHook = hook;
}

export function __getPasswordUpdateFailureHook(): (() => void) | null {
  if (process.env.NODE_ENV === "production") return null;
  return passwordUpdateFailureHook;
}

let userVerificationFailureHook: (() => void) | null = null;

/**
 * Narrow test seam for integration tests to inject an intentional failure during email verification.
 * Strictly disabled when NODE_ENV is production.
 */
export function __setUserVerificationFailureHook(hook: (() => void) | null) {
  if (process.env.NODE_ENV === "production") return;
  userVerificationFailureHook = hook;
}

export function __getUserVerificationFailureHook(): (() => void) | null {
  if (process.env.NODE_ENV === "production") return null;
  return userVerificationFailureHook;
}

let passwordResetPreLockHook: ((meta: { email: string; token: string }) => Promise<void> | void) | null = null;

/**
 * Narrow test seam for integration tests to inject deterministic concurrency barrier before advisory lock.
 * Strictly disabled when NODE_ENV is production.
 */
export function __setPasswordResetPreLockHook(hook: ((meta: { email: string; token: string }) => Promise<void> | void) | null) {
  if (process.env.NODE_ENV === "production") return;
  passwordResetPreLockHook = hook;
}

export function __getPasswordResetPreLockHook(): ((meta: { email: string; token: string }) => Promise<void> | void) | null {
  if (process.env.NODE_ENV === "production") return null;
  return passwordResetPreLockHook;
}

/**
 * Narrow test seam for integration tests to inject an authenticated caller.
 * Strictly disabled when NODE_ENV is production.
 */
export function __setTestUser(user: SessionUser | null) {
  if (process.env.NODE_ENV === "production") return;
  testUserOverride = user;
}

/**
 * Scoped async-local test seam to run concurrent operations as different users.
 * Strictly disabled when NODE_ENV is production.
 */
export function runWithTestUser<T>(user: SessionUser, fn: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === "production") return fn();
  return testUserStorage.run(user, fn);
}

export async function getCurrentUser() {
  if (process.env.NODE_ENV !== "production") {
    const scopedUser = testUserStorage.getStore();
    if (scopedUser) return scopedUser;
    if (testUserOverride) return testUserOverride;
  }
  const session = await getSession();
  if (!session?.user) return null;
  return session.user;
}

export async function requireAuth() {
  const user = await getCurrentUser();
  if (!user) {
    return {
      user: null,
      error: NextResponse.json(
        { success: false, error: "Unauthorized" },
        { status: 401 }
      ),
    };
  }
  return { user, error: null };
}

export async function requireRole(roles: string[]) {
  const { user, error } = await requireAuth();
  if (error) return { user: null, error };

  if (!roles.includes(user!.role)) {
    return {
      user: null,
      error: NextResponse.json(
        { success: false, error: "Insufficient permissions" },
        { status: 403 }
      ),
    };
  }
  return { user, error: null };
}
