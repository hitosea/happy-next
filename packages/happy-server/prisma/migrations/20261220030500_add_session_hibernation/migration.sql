-- AlterTable
ALTER TABLE "Session" ADD COLUMN "hibernatedMachineId" TEXT,
ADD COLUMN "hibernatedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Session_accountId_hibernatedMachineId_idx" ON "Session"("accountId", "hibernatedMachineId");
