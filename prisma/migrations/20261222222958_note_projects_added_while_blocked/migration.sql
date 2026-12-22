-- CreateTable
CREATE TABLE "_AddedWhileBlocked" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_AddedWhileBlocked_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "_AddedWhileBlocked_B_index" ON "_AddedWhileBlocked"("B");

-- AddForeignKey
ALTER TABLE "_AddedWhileBlocked" ADD CONSTRAINT "_AddedWhileBlocked_A_fkey" FOREIGN KEY ("A") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_AddedWhileBlocked" ADD CONSTRAINT "_AddedWhileBlocked_B_fkey" FOREIGN KEY ("B") REFERENCES "UserBlock"("id") ON DELETE CASCADE ON UPDATE CASCADE;
