import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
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

/**
 * Narrow test seam for integration tests to inject an authenticated caller.
 * Strictly disabled when NODE_ENV is production.
 */
export function __setTestUser(user: SessionUser | null) {
  if (process.env.NODE_ENV === "production") return;
  testUserOverride = user;
}

export async function getCurrentUser() {
  if (process.env.NODE_ENV !== "production" && testUserOverride) {
    return testUserOverride;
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
