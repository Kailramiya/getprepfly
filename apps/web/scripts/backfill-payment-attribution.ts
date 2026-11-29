/**
 * apps/web/scripts/backfill-payment-attribution.ts
 *
 * Safe backfill script for Payment.userId (strictly non-fabricating):
 *
 * Rules:
 * 1. Backfill ONLY from reliable sources:
 *    a) Payments already linked directly to ModuleAccess (paymentId on ModuleAccess points to Payment.id).
 *       Since ModuleAccess has a strict, verified userId, we can safely attribute Payment.userId.
 *    b) Razorpay order notes if available via API (verified metadata stored at order creation).
 * 2. Never guess or infer userId by amount, timestamp, or name heuristics.
 * 3. Leave payments with unconfirmed identity as NULL.
 * 4. Do NOT fabricate historical PaymentAccessGrant records when pre-migration boundary data
 *    (e.g. previous expiry prior to renewal) cannot be reliably established.
 * 5. Dry-run by default unless `--execute` is supplied.
 */

import * as dotenv from "dotenv";
import * as path from "path";

dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../.env.local") });

import { db } from "../src/lib/db";

async function main() {
  const isExecute = process.argv.includes("--execute");
  console.log(`=== Payment Attribution Backfill (Mode: ${isExecute ? "EXECUTE" : "DRY RUN"}) ===\n`);

  // 1. Find payments with NULL userId
  const unlinkedPayments = await db.payment.findMany({
    where: { userId: null },
    include: {
      moduleAccesses: true,
    },
  });

  console.log(`Found ${unlinkedPayments.length} payments without userId.\n`);

  let attributedCount = 0;
  let unverifiedCount = 0;

  for (const p of unlinkedPayments) {
    console.log(`Payment [${p.id}]: amount=₹${p.amount / 100}, status=${p.status}, order=${p.razorpayOrderId}, paymentId=${p.razorpayPaymentId}`);

    // Source A: Direct relationship via ModuleAccess
    if (p.moduleAccesses && p.moduleAccesses.length > 0) {
      const distinctUsers = Array.from(new Set(p.moduleAccesses.map((m) => m.userId)));
      if (distinctUsers.length === 1) {
        const verifiedUserId = distinctUsers[0];
        console.log(`  -> Reliable Source: Linked ModuleAccess records verify userId: ${verifiedUserId}`);
        console.log(`  -> Audit Notice: Historical grant boundaries (previousExpiry before renewal) cannot be reliably established for pre-migration payment. Skipping PaymentAccessGrant creation to prevent fabricated audit records.`);
        attributedCount++;

        if (isExecute) {
          await db.payment.update({
            where: { id: p.id },
            data: { userId: verifiedUserId },
          });
          console.log(`  -> [EXECUTED] Payment ${p.id} attributed to User ${verifiedUserId} (no fabricated grant created)`);
        } else {
          console.log(`  -> [WOULD EXECUTE] Would set Payment.userId = ${verifiedUserId} (no historical grant will be created)`);
        }
        continue;
      }
    }

    // Source B: Check Razorpay Order notes if gateway credentials available
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    let foundInNotes = false;

    if (keyId && keySecret && p.razorpayOrderId) {
      try {
        const res = await fetch(`https://api.razorpay.com/v1/orders/${p.razorpayOrderId}`, {
          headers: { Authorization: "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64") },
        });
        if (res.ok) {
          const order = await res.json();
          if (order.notes?.userId) {
            const verifiedUserId = order.notes.userId;
            console.log(`  -> Reliable Source: Razorpay order notes verify userId: ${verifiedUserId}`);
            foundInNotes = true;
            attributedCount++;

            if (isExecute) {
              await db.payment.update({
                where: { id: p.id },
                data: { userId: verifiedUserId },
              });
              console.log(`  -> [EXECUTED] Payment ${p.id} attributed to User ${verifiedUserId}`);
            } else {
              console.log(`  -> [WOULD EXECUTE] Would set userId = ${verifiedUserId}`);
            }
          }
        }
      } catch (e) {
        console.warn(`  -> Could not query Razorpay API for order ${p.razorpayOrderId}:`, e);
      }
    }

    if (!foundInNotes) {
      console.log(`  -> Unverified: No verified link or gateway notes found. Leaving userId as NULL per instructions.`);
      unverifiedCount++;
    }
  }

  console.log("\n=== Backfill Summary ===");
  console.log(`Total Unlinked: ${unlinkedPayments.length}`);
  console.log(`Attributed (Reliable): ${attributedCount}`);
  console.log(`Unverified (Left NULL): ${unverifiedCount}`);
}

main()
  .catch(console.error)
  .finally(() => db.$disconnect());
