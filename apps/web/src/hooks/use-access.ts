"use client";
import { useEffect, useState, useCallback } from "react";

export interface UserAccessData {
  hasAllAccess: boolean;
  modules: string[];
  expiresAt: Record<string, string> | string | null;
  centreId: string | null;
  role: string;
  isStaff: boolean;
  isTrial: boolean;
  trialEndsAt: string | null;
  trialExpired: boolean;
  canPracticeSpeaking: boolean;
  freeAiScoringsUsedToday?: number;
  freeAiScoringsRemaining?: number | null;
  freeSpeakingScoringsUsedToday: number;
  freeSpeakingScoringsRemaining: number | null;
  reason: string;
}

let accessPromise: Promise<{ success: boolean; data: UserAccessData } | null> | null = null;

export function getSharedAccess(forceRefresh = false): Promise<{ success: boolean; data: UserAccessData } | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (!accessPromise || forceRefresh) {
    accessPromise = fetch("/api/access/me")
      .then((r) => r.json())
      .catch((e) => {
        accessPromise = null;
        throw e;
      });
  }
  return accessPromise;
}

export function clearAccessCache() {
  accessPromise = null;
}

export function useAccess() {
  const [access, setAccess] = useState<UserAccessData | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getSharedAccess(true);
      if (data && data.success) {
        setAccess(data.data);
      }
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    getSharedAccess()
      .then((data) => {
        if (!mounted) return;
        if (data && data.success) {
          setAccess(data.data);
        }
      })
      .catch(() => { /* ignore */ })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const hasAccess = useCallback(
    (section?: string | null): boolean => {
      if (!access) return false;
      if (access.isStaff) return true;
      if (access.hasAllAccess) return true;
      if (!section) return false;
      return Array.isArray(access.modules) && access.modules.includes(section.toUpperCase());
    },
    [access]
  );

  const hasModuleAccess = useCallback(
    (section?: string | null): boolean => {
      return hasAccess(section);
    },
    [hasAccess]
  );

  // isPremium represents paid/privileged access (staff, active paid all-access, or active module plan).
  // Free trial grants temporary full access, but is distinguished via access.isTrial.
  const isPremium = Boolean(
    access &&
      (access.isStaff ||
        (!access.isTrial &&
          (access.hasAllAccess || (Array.isArray(access.modules) && access.modules.length > 0))))
  );

  return {
    access,
    loading,
    refresh,
    isPremium,
    hasAccess,
    hasModuleAccess,
    hasAllAccess: Boolean(access?.hasAllAccess),
    isTrial: Boolean(access?.isTrial),
    trialExpired: Boolean(access?.trialExpired),
  };
}
