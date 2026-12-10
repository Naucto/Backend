-- A refresh token now lapses after 30 days unused. Grants already out get those 30 days from now,
-- as if each had just been refreshed, rather than being cut off by the migration.
ALTER TABLE "AiGrant" ADD COLUMN "refreshExpiresAt" TIMESTAMP(3);
UPDATE "AiGrant" SET "refreshExpiresAt" = CURRENT_TIMESTAMP + INTERVAL '30 days';
ALTER TABLE "AiGrant" ALTER COLUMN "refreshExpiresAt" SET NOT NULL;

-- A device code is now its approver's, and goes with the account. Codes an account erased already
-- approved would otherwise still turn into a grant on the assistant's next poll.
DELETE FROM "AiDeviceCode" AS code
USING "User" AS account
WHERE code."userId" = account."id" AND account."deletedAt" IS NOT NULL;
DELETE FROM "AiDeviceCode" AS code
WHERE code."userId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "User" AS account WHERE account."id" = code."userId");

-- CreateIndex
CREATE INDEX "AiDeviceCode_expiresAt_idx" ON "AiDeviceCode"("expiresAt");

-- AddForeignKey
ALTER TABLE "AiDeviceCode" ADD CONSTRAINT "AiDeviceCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
