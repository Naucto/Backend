-- A game's size becomes the bytes of its latest save as stored, and nothing in the Backend decodes
-- the document any more. Written by hand: the generated migration only dropped the column.
--
-- "content_size" held a per-category breakdown read from the decoded document; nothing reads it
-- now. "content_size_total" held the sum of that breakdown, a figure that is not a byte count:
-- every value is cleared, so the backfill task reads each project's stored size again from the
-- bucket, and the size route reads it on demand meanwhile. Both were derived from the stored
-- saves, which stay untouched, so nothing is lost. "updatedAt" is left alone: Prisma sets it, not
-- the database, and this is no edit of the game.
--
-- One transaction: Prisma sends this file as a single query, which Postgres runs as one
-- transaction. The two statements below stop a runner that would commit statement by statement,
-- which could drop the breakdown and leave the old totals to pass for byte counts.
SELECT set_config('naucto.one_transaction', 'yes', true);

DO $$
BEGIN
    IF current_setting('naucto.one_transaction', true) IS DISTINCT FROM 'yes' THEN
        RAISE EXCEPTION 'This migration must run as one transaction.';
    END IF;
END
$$;

UPDATE "Project" SET "content_size_total" = NULL;

ALTER TABLE "Project" DROP COLUMN "content_size";
