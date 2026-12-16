-- The assistant's draft and its base leave the database for the bucket, as opaque blobs like every
-- other game document. A draft held only in a column cannot be moved there by SQL: the workspaces
-- are dropped, and each opens again from the latest save the next time the assistant asks.
DELETE FROM "AiWorkspace";

ALTER TABLE "AiWorkspace" DROP COLUMN "base",
DROP COLUMN "draft",
ADD COLUMN "baseKey" TEXT NOT NULL,
ADD COLUMN "draftKey" TEXT NOT NULL;
