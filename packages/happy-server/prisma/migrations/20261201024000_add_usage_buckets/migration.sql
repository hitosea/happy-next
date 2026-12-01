-- CreateTable
CREATE TABLE "UsageBucket" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "bucketStart" TIMESTAMP(3) NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UsageBucket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UsageBucket_accountId_bucketStart_idx" ON "UsageBucket"("accountId", "bucketStart");

-- CreateIndex
CREATE INDEX "UsageBucket_accountId_provider_bucketStart_idx" ON "UsageBucket"("accountId", "provider", "bucketStart");

-- CreateIndex
CREATE UNIQUE INDEX "UsageBucket_accountId_machineId_provider_bucketStart_key" ON "UsageBucket"("accountId", "machineId", "provider", "bucketStart");

-- AddForeignKey
ALTER TABLE "UsageBucket" ADD CONSTRAINT "UsageBucket_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UsageBucket" ADD CONSTRAINT "UsageBucket_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE CASCADE ON UPDATE CASCADE;
