-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "parentSessionId" TEXT,
ADD COLUMN     "subsessionDepth" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "subsessionBatchId" TEXT,
ADD COLUMN     "subsessionStatus" TEXT;

-- CreateTable
CREATE TABLE "SubsessionCallback" (
    "subsessionId" TEXT NOT NULL,
    "parentSessionId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "batchId" TEXT,
    "status" TEXT NOT NULL,
    "sealedSummary" TEXT,
    "endedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubsessionCallback_pkey" PRIMARY KEY ("subsessionId","parentSessionId")
);

-- CreateIndex
CREATE INDEX "Session_accountId_parentSessionId_idx" ON "Session"("accountId", "parentSessionId");

-- CreateIndex
CREATE INDEX "Session_accountId_subsessionBatchId_idx" ON "Session"("accountId", "subsessionBatchId");

-- CreateIndex
CREATE INDEX "SubsessionCallback_accountId_parentSessionId_endedAt_idx" ON "SubsessionCallback"("accountId", "parentSessionId", "endedAt" ASC);
