-- AlterTable: Add userId to Payment
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "userId" TEXT;

-- CreateIndex: Add index on Payment(userId)
CREATE INDEX IF NOT EXISTS "Payment_userId_idx" ON "Payment"("userId");

-- AddForeignKey: Payment -> User
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Payment_userId_fkey'
  ) THEN
    ALTER TABLE "Payment" ADD CONSTRAINT "Payment_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- CreateTable: PaymentAccessGrant
CREATE TABLE IF NOT EXISTS "PaymentAccessGrant" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "moduleAccessId" TEXT,
    "section" "QuestionSection",
    "daysGranted" INTEGER NOT NULL,
    "previousExpiry" TIMESTAMP(3),
    "newExpiry" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAccessGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndexes: PaymentAccessGrant
CREATE INDEX IF NOT EXISTS "PaymentAccessGrant_paymentId_idx" ON "PaymentAccessGrant"("paymentId");
CREATE INDEX IF NOT EXISTS "PaymentAccessGrant_userId_idx" ON "PaymentAccessGrant"("userId");
CREATE INDEX IF NOT EXISTS "PaymentAccessGrant_moduleAccessId_idx" ON "PaymentAccessGrant"("moduleAccessId");

-- AddForeignKeys: PaymentAccessGrant
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PaymentAccessGrant_paymentId_fkey'
  ) THEN
    ALTER TABLE "PaymentAccessGrant" ADD CONSTRAINT "PaymentAccessGrant_paymentId_fkey"
      FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PaymentAccessGrant_userId_fkey'
  ) THEN
    ALTER TABLE "PaymentAccessGrant" ADD CONSTRAINT "PaymentAccessGrant_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PaymentAccessGrant_moduleAccessId_fkey'
  ) THEN
    ALTER TABLE "PaymentAccessGrant" ADD CONSTRAINT "PaymentAccessGrant_moduleAccessId_fkey"
      FOREIGN KEY ("moduleAccessId") REFERENCES "ModuleAccess"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
