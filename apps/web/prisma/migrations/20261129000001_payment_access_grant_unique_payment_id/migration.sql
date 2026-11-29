-- CreateUniqueIndex: Enforce exactly one PaymentAccessGrant per paymentId
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentAccessGrant_paymentId_key" ON "PaymentAccessGrant"("paymentId");
