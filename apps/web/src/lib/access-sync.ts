import { db } from "./db";
import { Prisma } from "@prisma/client";

export interface SyncExpiredAccessResult {
  moduleAccessExpired: number;
  centreStudentSeatsExpired: number;
  centreSubscriptionsExpired: number;
  centresPremiumDeactivated: number;
}

/**
 * Synchronize expired access and subscription records to non-active statuses.
 * Idempotent, safe across repeated executions, and preserves complete payment & audit history.
 */
export async function syncExpiredAccess(
  txClient?: any,
  now: Date = new Date()
): Promise<SyncExpiredAccessResult> {
  const executeWithTx = async (tx: any): Promise<SyncExpiredAccessResult> => {
    // 1. ModuleAccess: isActive = true and expiresAt <= now -> isActive = false
    const moduleAccessResult = await tx.moduleAccess.updateMany({
      where: {
        isActive: true,
        expiresAt: { lte: now },
      },
      data: {
        isActive: false,
      },
    });

    // 2. CentreStudentSeat: status = "ACTIVE" and endDate <= now -> status = "EXPIRED"
    const seatsResult = await tx.centreStudentSeat.updateMany({
      where: {
        status: "ACTIVE",
        endDate: { lte: now },
      },
      data: {
        status: "EXPIRED",
      },
    });

    // 3. CentreSubscription: status = "ACTIVE", endDate IS NOT NULL, and endDate <= now -> status = "EXPIRED"
    const subscriptionsResult = await tx.centreSubscription.updateMany({
      where: {
        status: "ACTIVE",
        endDate: {
          not: null,
          lte: now,
        },
      },
      data: {
        status: "EXPIRED",
      },
    });

    // 4. Centre: isPremiumCentre = true, premiumUntil IS NOT NULL, and premiumUntil <= now
    // Concurrency safe: acquired locks and re-checks guarantee a concurrent renewal cannot be overwritten.
    const expiredCandidateCentres = await tx.centre.findMany({
      where: {
        isPremiumCentre: true,
        premiumUntil: {
          not: null,
          lte: now,
        },
      },
      select: {
        id: true,
      },
    });

    let centresPremiumDeactivated = 0;
    for (const candidate of expiredCandidateCentres) {
      // Concurrency safety: acquire an exclusive row lock on this Centre record.
      // This serializes with any concurrent activateCentrePlan() or admin update.
      await tx.$queryRaw`SELECT 1 FROM "Centre" WHERE id = ${candidate.id} FOR UPDATE`;

      // Re-read fresh centre state under the exclusive row lock
      const centre = await tx.centre.findUnique({
        where: { id: candidate.id },
        select: { id: true, isPremiumCentre: true, premiumUntil: true },
      });

      // If the centre was renewed concurrently, premiumUntil is now future or null (permanent)
      if (!centre || !centre.isPremiumCentre || centre.premiumUntil === null || centre.premiumUntil.getTime() > now.getTime()) {
        continue;
      }

      // Check if there is another valid subscription keeping this centre premium:
      // An active subscription with endDate > now, or an active subscription with endDate IS NULL
      const validSub = await tx.centreSubscription.findFirst({
        where: {
          centreId: centre.id,
          status: "ACTIVE",
          OR: [
            { endDate: null },
            { endDate: { gt: now } },
          ],
        },
      });

      if (!validSub) {
        // Atomic conditional update ensuring we never overwrite if touched in the interim
        const updateRes = await tx.centre.updateMany({
          where: {
            id: centre.id,
            isPremiumCentre: true,
            premiumUntil: {
              not: null,
              lte: now,
            },
          },
          data: {
            isPremiumCentre: false,
          },
        });
        if (updateRes.count > 0) {
          centresPremiumDeactivated++;
        }
      } else if (validSub.endDate && validSub.endDate.getTime() > now.getTime()) {
        // Heal stale premiumUntil to match valid ongoing subscription
        await tx.centre.updateMany({
          where: {
            id: centre.id,
            premiumUntil: {
              not: null,
              lte: now,
            },
          },
          data: {
            premiumUntil: validSub.endDate,
          },
        });
      }
    }

    return {
      moduleAccessExpired: moduleAccessResult.count,
      centreStudentSeatsExpired: seatsResult.count,
      centreSubscriptionsExpired: subscriptionsResult.count,
      centresPremiumDeactivated,
    };
  };

  if (txClient) {
    return executeWithTx(txClient);
  }
  return db.$transaction(async (tx) => executeWithTx(tx));
}
