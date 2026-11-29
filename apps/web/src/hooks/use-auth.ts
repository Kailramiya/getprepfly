"use client";

import { useSession } from "next-auth/react";
import { useAccess } from "./use-access";

export function useAuth() {
  const { data: session, status, update } = useSession();
  const {
    access,
    loading: accessLoading,
    refresh: refreshAccess,
    isPremium: accessIsPremium,
    hasAccess,
    hasModuleAccess,
    hasAllAccess,
    isTrial,
    trialExpired,
  } = useAccess();

  const isSuperAdmin = session?.user?.role === "SUPER_ADMIN";

  return {
    user: session?.user
      ? {
          id: session.user.id,
          name: session.user.name || "",
          email: session.user.email || "",
          image: session.user.image,
          role: session.user.role,
          centreId: session.user.centreId,
          centreName: session.user.centreName,
          centreSlug: session.user.centreSlug,
          planType: session.user.planType,
        }
      : null,
    isLoading: status === "loading" || accessLoading,
    isAuthenticated: status === "authenticated",
    isStudent: session?.user?.role === "STUDENT",
    isTeacher: session?.user?.role === "TEACHER",
    isCentreAdmin: session?.user?.role === "CENTRE_ADMIN",
    isSuperAdmin,
    // Authoritative entitlement check based on real-time /api/access/me (ModuleAccess & Centre entitlement)
    // instead of the legacy StudentPlan.planType.
    isPremium: isSuperAdmin || accessIsPremium,
    access,
    hasAccess,
    hasModuleAccess,
    hasAllAccess: isSuperAdmin || hasAllAccess,
    isTrial,
    trialExpired,
    refreshAccess,
    updateSession: update,
  };
}
