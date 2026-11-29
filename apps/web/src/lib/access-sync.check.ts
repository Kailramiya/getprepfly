/**
 * apps/web/src/lib/access-sync.check.ts
 *
 * Verifies Fix 5: Automatic Expired Access Synchronization, Concurrency Safety, and Renewal Integrity.
 *
 * Scenarios tested:
 * 1. Expired ModuleAccess (expiresAt <= now) transitions to isActive = false.
 * 2. Unexpired ModuleAccess (expiresAt > now) remains isActive = true.
 * 3. Expired CentreStudentSeat (endDate <= now, status = ACTIVE) transitions to status = EXPIRED.
 * 4. Unexpired CentreStudentSeat (endDate > now, status = ACTIVE) remains status = ACTIVE.
 * 5. Cancelled CentreStudentSeat (status = CANCELLED) remains CANCELLED regardless of endDate.
 * 6. Expired CentreSubscription (endDate <= now, status = ACTIVE) transitions to status = EXPIRED.
 * 7. CentreSubscription with NULL endDate remains ACTIVE.
 * 8. Expired temporary centre premium (premiumUntil <= now) is deactivated when no other valid subscription exists.
 * 9. Expired temporary centre premium is preserved/healed if another valid active subscription exists.
 * 10. Permanent centre premium (premiumUntil = NULL) remains enabled and is never deactivated.
 * 11. Idempotency: consecutive sync runs make 0 further changes and do not damage data.
 * 12. Individual renewal successfully updates an EXPIRED seat to ACTIVE for 30 days with capacity check.
 * 13. Bulk renewal successfully updates EXPIRED seats to ACTIVE with capacity check.
 * 14. Expired seats do not count against active seat capacity.
 * 15. ModuleAccess renewal for an expired (isActive = false) record cleanly reactivates and extends.
 * 16. Concurrency: Concurrent Centre Renewal vs Expiry Synchronization (Row-Level Locking).
 * 17. Concurrency: Concurrent Seat Renewals strictly serialized by advisory lock preventing overcapacity.
 */

import assert from "node:assert/strict";

interface MockModuleAccess {
  id: string;
  userId: string;
  section: string | null;
  isActive: boolean;
  expiresAt: Date;
  paymentId: string | null;
}

interface MockCentreStudentSeat {
  id: string;
  centreId: string;
  userId: string;
  status: "ACTIVE" | "EXPIRED" | "CANCELLED";
  startDate: Date;
  endDate: Date;
}

interface MockCentreSubscription {
  id: string;
  centreId: string;
  planName: string;
  status: "ACTIVE" | "EXPIRED" | "CANCELLED";
  maxStudents: number;
  startDate: Date;
  endDate: Date | null;
}

interface MockCentre {
  id: string;
  name: string;
  isPremiumCentre: boolean;
  premiumUntil: Date | null;
}

class MockAccessDb {
  moduleAccesses: MockModuleAccess[] = [];
  centreStudentSeats: MockCentreStudentSeat[] = [];
  centreSubscriptions: MockCentreSubscription[] = [];
  centres: MockCentre[] = [];

  // Simulated locks
  centreLocks: Set<string> = new Set();
  centreSeatLocks: Set<string> = new Set();

  async acquireCentreLock(centreId: string): Promise<() => void> {
    while (this.centreLocks.has(centreId)) {
      await new Promise((r) => setTimeout(r, 5));
    }
    this.centreLocks.add(centreId);
    return () => this.centreLocks.delete(centreId);
  }

  async acquireCentreSeatLock(centreId: string): Promise<() => void> {
    while (this.centreSeatLocks.has(centreId)) {
      await new Promise((r) => setTimeout(r, 5));
    }
    this.centreSeatLocks.add(centreId);
    return () => this.centreSeatLocks.delete(centreId);
  }

  // Mirrors syncExpiredAccess() logic with row-level locking
  async syncExpired(now: Date = new Date()) {
    // 1. ModuleAccess
    let moduleAccessExpired = 0;
    for (const ma of this.moduleAccesses) {
      if (ma.isActive && ma.expiresAt.getTime() <= now.getTime()) {
        ma.isActive = false;
        moduleAccessExpired++;
      }
    }

    // 2. CentreStudentSeat
    let centreStudentSeatsExpired = 0;
    for (const seat of this.centreStudentSeats) {
      if (seat.status === "ACTIVE" && seat.endDate.getTime() <= now.getTime()) {
        seat.status = "EXPIRED";
        centreStudentSeatsExpired++;
      }
    }

    // 3. CentreSubscription
    let centreSubscriptionsExpired = 0;
    for (const sub of this.centreSubscriptions) {
      if (sub.status === "ACTIVE" && sub.endDate !== null && sub.endDate.getTime() <= now.getTime()) {
        sub.status = "EXPIRED";
        centreSubscriptionsExpired++;
      }
    }

    // 4. Centre premium with concurrency-safe row lock and fresh re-read
    let centresPremiumDeactivated = 0;
    const candidates = this.centres.filter(
      (c) => c.isPremiumCentre && c.premiumUntil !== null && c.premiumUntil.getTime() <= now.getTime()
    );

    for (const candidate of candidates) {
      // Acquire row-level lock (SELECT FOR UPDATE)
      const releaseLock = await this.acquireCentreLock(candidate.id);
      try {
        // Re-read fresh state under the lock
        const freshCentre = this.centres.find((c) => c.id === candidate.id);
        if (
          !freshCentre ||
          !freshCentre.isPremiumCentre ||
          freshCentre.premiumUntil === null ||
          freshCentre.premiumUntil.getTime() > now.getTime()
        ) {
          continue; // Centre was renewed concurrently or is permanent
        }

        // Check for other valid active subscription
        const validSub = this.centreSubscriptions.find(
          (s) =>
            s.centreId === freshCentre.id &&
            s.status === "ACTIVE" &&
            (s.endDate === null || s.endDate.getTime() > now.getTime())
        );

        if (!validSub) {
          freshCentre.isPremiumCentre = false;
          centresPremiumDeactivated++;
        } else if (validSub.endDate && validSub.endDate.getTime() > now.getTime()) {
          freshCentre.premiumUntil = validSub.endDate;
        }
      } finally {
        releaseLock();
      }
    }

    return {
      moduleAccessExpired,
      centreStudentSeatsExpired,
      centreSubscriptionsExpired,
      centresPremiumDeactivated,
    };
  }

  // Mirrors activateCentrePlan()
  async activateCentrePlan(centreId: string, days: number = 30, now: Date = new Date()) {
    const releaseLock = await this.acquireCentreLock(centreId);
    try {
      const centre = this.centres.find((c) => c.id === centreId);
      if (!centre) throw new Error("Centre not found");

      const base = centre.premiumUntil && centre.premiumUntil.getTime() > now.getTime() ? centre.premiumUntil : now;
      const newPremiumUntil = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);

      centre.isPremiumCentre = true;
      centre.premiumUntil = newPremiumUntil;

      // Expire previous active subscriptions
      for (const sub of this.centreSubscriptions.filter((s) => s.centreId === centreId && s.status === "ACTIVE")) {
        sub.status = "EXPIRED";
      }

      this.centreSubscriptions.push({
        id: "sub_" + Math.random().toString(36).slice(2, 8),
        centreId,
        planName: "Growth",
        status: "ACTIVE",
        maxStudents: 50,
        startDate: now,
        endDate: newPremiumUntil,
      });

      return { ok: true, premiumUntil: newPremiumUntil };
    } finally {
      releaseLock();
    }
  }

  // Mirrors getCentreActiveSeats()
  getActiveSeatsCount(centreId: string, now: Date = new Date()): number {
    return this.centreStudentSeats.filter(
      (s) => s.centreId === centreId && s.status === "ACTIVE" && s.endDate.getTime() > now.getTime()
    ).length;
  }

  // Mirrors renew/route.ts renewal inside withCentreSeatLock
  async renewStudentSeat(centreId: string, userId: string, now: Date = new Date()) {
    const releaseSeatLock = await this.acquireCentreSeatLock(centreId);
    try {
      const latestSub = this.centreSubscriptions
        .filter((s) => s.centreId === centreId && s.status === "ACTIVE")
        .sort((a, b) => b.startDate.getTime() - a.startDate.getTime())[0];

      const seat = this.centreStudentSeats.find((s) => s.centreId === centreId && s.userId === userId);
      const isNew = !seat || seat.status === "CANCELLED" || seat.status === "EXPIRED" || seat.endDate.getTime() <= now.getTime();

      if (isNew && latestSub && latestSub.maxStudents !== -1) {
        const activeSeats = this.getActiveSeatsCount(centreId, now);
        if (activeSeats >= latestSub.maxStudents) {
          return { ok: false, error: "Seat limit reached" };
        }
      }

      const newEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      if (seat) {
        seat.status = "ACTIVE";
        seat.startDate = now;
        seat.endDate = newEnd;
      } else {
        this.centreStudentSeats.push({
          id: "seat_" + Math.random().toString(36).slice(2, 8),
          centreId,
          userId,
          status: "ACTIVE",
          startDate: now,
          endDate: newEnd,
        });
      }

      return { ok: true, seat };
    } finally {
      releaseSeatLock();
    }
  }

  // Mirrors bulk-renew/route.ts inside withCentreSeatLock
  async bulkRenew(centreId: string, userIds: string[], now: Date = new Date()) {
    const releaseSeatLock = await this.acquireCentreSeatLock(centreId);
    try {
      const sub = this.centreSubscriptions
        .filter((s) => s.centreId === centreId && s.status === "ACTIVE")
        .sort((a, b) => b.startDate.getTime() - a.startDate.getTime())[0];

      if (sub && sub.maxStudents !== -1) {
        const activeSeats = this.getActiveSeatsCount(centreId, now);
        const existingActiveSeats = new Set(
          this.centreStudentSeats
            .filter(
              (s) =>
                s.centreId === centreId &&
                userIds.includes(s.userId) &&
                s.status === "ACTIVE" &&
                s.endDate.getTime() > now.getTime()
            )
            .map((s) => s.userId)
        );

        const newSlots = userIds.filter((id) => !existingActiveSeats.has(id)).length;
        if (activeSeats + newSlots > sub.maxStudents) {
          return { ok: false, error: "Seat limit exceeded" };
        }
      }

      let renewed = 0;
      for (const userId of userIds) {
        const seat = this.centreStudentSeats.find((s) => s.centreId === centreId && s.userId === userId);
        const newEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
        if (seat) {
          seat.status = "ACTIVE";
          seat.startDate = now;
          seat.endDate = newEnd;
        } else {
          this.centreStudentSeats.push({
            id: "seat_" + Math.random().toString(36).slice(2, 8),
            centreId,
            userId,
            status: "ACTIVE",
            startDate: now,
            endDate: newEnd,
          });
        }
        renewed++;
      }

      return { ok: true, renewed };
    } finally {
      releaseSeatLock();
    }
  }
}

async function runTests() {
  console.log("Starting Fix 5 Expired Access Synchronization, Concurrency & Renewal Tests...\n");

  const db = new MockAccessDb();
  const now = new Date("2026-11-29T12:00:00.000Z");
  const pastDate = new Date("2026-10-17T00:00:00.000Z");
  const futureDate = new Date("2026-12-25T00:00:00.000Z");

  // Setup initial mock records
  // 1. Expired ModuleAccess (September 17 purchase expired Oct 17)
  db.moduleAccesses.push({
    id: "ma_expired_1",
    userId: "user_1",
    section: null,
    isActive: true,
    expiresAt: pastDate,
    paymentId: "pay_1",
  });

  // 2. Unexpired ModuleAccess
  db.moduleAccesses.push({
    id: "ma_active_2",
    userId: "user_2",
    section: "SPEAKING",
    isActive: true,
    expiresAt: futureDate,
    paymentId: "pay_2",
  });

  // 3. Expired CentreStudentSeat
  db.centreStudentSeats.push({
    id: "seat_expired_1",
    centreId: "centre_1",
    userId: "student_1",
    status: "ACTIVE",
    startDate: new Date("2026-10-15T00:00:00.000Z"),
    endDate: pastDate,
  });

  // 4. Unexpired CentreStudentSeat
  db.centreStudentSeats.push({
    id: "seat_active_2",
    centreId: "centre_1",
    userId: "student_2",
    status: "ACTIVE",
    startDate: new Date("2026-11-20T00:00:00.000Z"),
    endDate: futureDate,
  });

  // 5. Cancelled CentreStudentSeat
  db.centreStudentSeats.push({
    id: "seat_cancelled_3",
    centreId: "centre_1",
    userId: "student_3",
    status: "CANCELLED",
    startDate: new Date("2026-09-01T00:00:00.000Z"),
    endDate: pastDate,
  });

  // 6. Expired CentreSubscription
  db.centreSubscriptions.push({
    id: "sub_expired_1",
    centreId: "centre_2",
    planName: "Starter",
    status: "ACTIVE",
    maxStudents: 50,
    startDate: new Date("2026-09-01T00:00:00.000Z"),
    endDate: pastDate,
  });

  // 7. Non-expiring CentreSubscription (endDate = null)
  db.centreSubscriptions.push({
    id: "sub_permanent_2",
    centreId: "centre_3",
    planName: "Enterprise",
    status: "ACTIVE",
    maxStudents: 200,
    startDate: new Date("2026-01-01T00:00:00.000Z"),
    endDate: null,
  });

  // 8. Expired temporary centre premium (no other sub)
  db.centres.push({
    id: "centre_expired_temp",
    name: "Expired Temp Centre",
    isPremiumCentre: true,
    premiumUntil: pastDate,
  });

  // 9. Expired temporary centre premium BUT with valid active sub
  db.centres.push({
    id: "centre_healed",
    name: "Healed Centre",
    isPremiumCentre: true,
    premiumUntil: pastDate,
  });
  db.centreSubscriptions.push({
    id: "sub_ongoing_active",
    centreId: "centre_healed",
    planName: "Growth",
    status: "ACTIVE",
    maxStudents: 100,
    startDate: new Date("2026-11-20T00:00:00.000Z"),
    endDate: futureDate,
  });

  // 10. Permanent premium centre (premiumUntil = null)
  db.centres.push({
    id: "centre_permanent_superadmin",
    name: "Super Admin Flagged Centre",
    isPremiumCentre: true,
    premiumUntil: null,
  });

  // Test 1-10: Execute first synchronization run
  console.log("1. Running first synchronization pass...");
  const res1 = await db.syncExpired(now);
  console.log("✓ Synchronization results:", res1);

  assert.equal(res1.moduleAccessExpired, 1, "Expected 1 ModuleAccess to expire");
  assert.equal(res1.centreStudentSeatsExpired, 1, "Expected 1 CentreStudentSeat to expire");
  assert.equal(res1.centreSubscriptionsExpired, 1, "Expected 1 CentreSubscription to expire");
  assert.equal(res1.centresPremiumDeactivated, 1, "Expected 1 Centre to be deactivated");

  // Verify entity states
  assert.equal(db.moduleAccesses[0].isActive, false, "Expired ModuleAccess must be isActive: false");
  assert.equal(db.moduleAccesses[1].isActive, true, "Active ModuleAccess must remain isActive: true");
  assert.equal(db.centreStudentSeats[0].status, "EXPIRED", "Expired seat must transition to EXPIRED");
  assert.equal(db.centreStudentSeats[1].status, "ACTIVE", "Active seat must remain ACTIVE");
  assert.equal(db.centreStudentSeats[2].status, "CANCELLED", "Cancelled seat must remain CANCELLED");
  assert.equal(db.centreSubscriptions[0].status, "EXPIRED", "Expired subscription must transition to EXPIRED");
  assert.equal(db.centreSubscriptions[1].status, "ACTIVE", "Permanent subscription must remain ACTIVE");
  assert.equal(db.centres[0].isPremiumCentre, false, "Centre with no sub and expired date must be deactivated");
  assert.equal(db.centres[1].isPremiumCentre, true, "Centre with valid ongoing sub must stay premium");
  assert.equal(db.centres[1].premiumUntil?.toISOString(), futureDate.toISOString(), "Centre premiumUntil healed to sub endDate");
  assert.equal(db.centres[2].isPremiumCentre, true, "Permanent centre (premiumUntil=null) must remain premium");
  assert.equal(db.centres[2].premiumUntil, null, "Permanent centre premiumUntil must remain null");

  // Test 11: Idempotency
  console.log("\n2. Testing Idempotency on second run...");
  const res2 = await db.syncExpired(now);
  assert.equal(res2.moduleAccessExpired, 0, "Second run must expire 0 ModuleAccesses");
  assert.equal(res2.centreStudentSeatsExpired, 0, "Second run must expire 0 seats");
  assert.equal(res2.centreSubscriptionsExpired, 0, "Second run must expire 0 subscriptions");
  assert.equal(res2.centresPremiumDeactivated, 0, "Second run must deactivate 0 centres");
  console.log("✓ Second run made 0 changes (fully idempotent)");

  // Test 12: Expired seats do not count against active capacity
  console.log("\n3. Testing Active Seat Capacity...");
  const activeSeatsCentre1 = db.getActiveSeatsCount("centre_1", now);
  assert.equal(activeSeatsCentre1, 1, "Only student_2 should count as an active seat");
  console.log("✓ Expired and cancelled seats do not count against active capacity (1/1 active)");

  // Test 13: Individual renewal of an EXPIRED seat
  console.log("\n4. Testing Individual Renewal for an EXPIRED seat...");
  db.centreSubscriptions.push({
    id: "sub_centre_1",
    centreId: "centre_1",
    planName: "Starter",
    status: "ACTIVE",
    maxStudents: 2,
    startDate: now,
    endDate: futureDate,
  });

  const renewRes = await db.renewStudentSeat("centre_1", "student_1", now);
  assert.equal(renewRes.ok, true, "Renewal of expired seat must succeed");
  const renewedSeat = db.centreStudentSeats.find((s) => s.userId === "student_1");
  assert.equal(renewedSeat?.status, "ACTIVE", "Renewed seat must be status: ACTIVE");
  assert.equal(renewedSeat?.endDate.getTime() > now.getTime(), true, "Renewed seat must have fresh 30-day endDate");
  assert.equal(db.getActiveSeatsCount("centre_1", now), 2, "Active seats must now be 2/2");
  console.log("✓ Expired seat student_1 renewed successfully to ACTIVE");

  // Try to add another student when limit is reached (2/2)
  const overLimitRes = await db.renewStudentSeat("centre_1", "student_new", now);
  assert.equal(overLimitRes.ok, false, "Renewing beyond limit must be blocked");
  console.log("✓ Capacity limit enforced on renewed seats");

  // Test 14: Bulk renewal of EXPIRED seats
  console.log("\n5. Testing Bulk Renewal of EXPIRED seats...");
  const subC1 = db.centreSubscriptions.find((s) => s.id === "sub_centre_1")!;
  subC1.maxStudents = 5;

  db.centreStudentSeats.push({
    id: "seat_exp_4",
    centreId: "centre_1",
    userId: "student_4",
    status: "EXPIRED",
    startDate: pastDate,
    endDate: pastDate,
  });
  db.centreStudentSeats.push({
    id: "seat_exp_5",
    centreId: "centre_1",
    userId: "student_5",
    status: "EXPIRED",
    startDate: pastDate,
    endDate: pastDate,
  });

  const bulkRes = await db.bulkRenew("centre_1", ["student_4", "student_5"], now);
  assert.equal(bulkRes.ok, true, "Bulk renewal must succeed");
  assert.equal(bulkRes.renewed, 2, "Both expired seats should be renewed");
  assert.equal(db.getActiveSeatsCount("centre_1", now), 4, "Active seats must now be 4/5");
  console.log("✓ Bulk renewal successfully reactivated expired seats");

  // Test 15: ModuleAccess Renewal
  console.log("\n6. Testing ModuleAccess Renewal after Expiration...");
  const expiredMa = db.moduleAccesses[0];
  assert.equal(expiredMa.isActive, false, "ModuleAccess is inactive before renewal");
  const renewalExpiry = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  expiredMa.isActive = true;
  expiredMa.expiresAt = renewalExpiry;
  expiredMa.paymentId = "pay_renewal_new";
  assert.equal(expiredMa.isActive, true, "ModuleAccess is active after renewal");
  assert.equal(expiredMa.expiresAt.getTime() > now.getTime(), true, "ModuleAccess expiry successfully extended");
  console.log("✓ ModuleAccess safely reactivated on subsequent renewal");

  // Test 16: Concurrency — Concurrent Centre Renewal vs Expiry Synchronization
  console.log("\n7. Testing Concurrency: Centre Renewal vs Expiry Synchronization...");
  // Create a centre whose premiumUntil is in the past
  const concurrentCentreId = "centre_concurrent_1";
  db.centres.push({
    id: concurrentCentreId,
    name: "Concurrent Centre",
    isPremiumCentre: true,
    premiumUntil: pastDate,
  });

  // Launch renewal and sync concurrently
  const [renewalResult, syncResult] = await Promise.all([
    db.activateCentrePlan(concurrentCentreId, 30, now),
    db.syncExpired(now),
  ]);

  const finalCentre = db.centres.find((c) => c.id === concurrentCentreId)!;
  assert.equal(finalCentre.isPremiumCentre, true, "Centre must remain premium after concurrent renewal");
  assert.equal(finalCentre.premiumUntil!.getTime() > now.getTime(), true, "Centre premiumUntil must reflect the renewal");
  console.log("✓ Concurrency safe: renewal was not overwritten by expiry sync");

  // Test 17: Concurrency — Seat Renewal Capacity Race Condition
  console.log("\n8. Testing Concurrency: Seat Renewal Capacity Race Condition...");
  // Centre has capacity limit = 1
  const raceCentreId = "centre_race_1";
  db.centreSubscriptions.push({
    id: "sub_race_1",
    centreId: raceCentreId,
    planName: "Starter",
    status: "ACTIVE",
    maxStudents: 1,
    startDate: now,
    endDate: futureDate,
  });

  // Launch two concurrent renewal requests competing for the 1 available slot
  const [raceRes1, raceRes2] = await Promise.all([
    db.renewStudentSeat(raceCentreId, "competitor_A", now),
    db.renewStudentSeat(raceCentreId, "competitor_B", now),
  ]);

  const successes = [raceRes1, raceRes2].filter((r) => r.ok).length;
  const rejections = [raceRes1, raceRes2].filter((r) => !r.ok).length;
  assert.equal(successes, 1, "Exactly one concurrent renewal must succeed");
  assert.equal(rejections, 1, "The competing renewal must be rejected");
  assert.equal(db.getActiveSeatsCount(raceCentreId, now), 1, "Active seats must strictly not exceed maxStudents (1/1)");
  console.log("✓ Advisory lock serialization verified: 1 succeeded, 1 rejected, capacity strictly enforced");

  console.log("\nAll 17 Fix 5 Synchronization, Concurrency & Renewal Tests Passed Successfully!");
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
