-- CreateTable
CREATE TABLE "ScheduledTask" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "scheduleKind" TEXT NOT NULL,
    "scheduleSpec" JSONB NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastRunStatus" TEXT,
    "overlapPolicy" TEXT NOT NULL DEFAULT 'skip',
    "offlinePolicy" TEXT NOT NULL DEFAULT 'skip',
    "offlineGraceSec" INTEGER NOT NULL DEFAULT 3600,
    "timeoutSec" INTEGER NOT NULL DEFAULT 1800,
    "notifyPolicy" TEXT NOT NULL DEFAULT 'on_error',
    "sessionMode" TEXT NOT NULL DEFAULT 'new',
    "reuseSessionId" TEXT,
    "externalSource" TEXT,
    "externalResourceId" TEXT,
    "sealedPayload" TEXT NOT NULL,
    "payloadVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduledTaskRun" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "triggerType" TEXT NOT NULL,
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "dispatchToken" TEXT NOT NULL,
    "sessionId" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "errorCode" TEXT,
    "sealedResult" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledTaskRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ScheduledTask_enabled_nextRunAt_idx" ON "ScheduledTask"("enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "ScheduledTask_accountId_updatedAt_idx" ON "ScheduledTask"("accountId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "ScheduledTask_accountId_machineId_idx" ON "ScheduledTask"("accountId", "machineId");

-- CreateIndex
CREATE INDEX "ScheduledTask_accountId_externalSource_externalResourceId_idx" ON "ScheduledTask"("accountId", "externalSource", "externalResourceId");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduledTaskRun_dispatchToken_key" ON "ScheduledTaskRun"("dispatchToken");

-- CreateIndex
CREATE INDEX "ScheduledTaskRun_taskId_createdAt_idx" ON "ScheduledTaskRun"("taskId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ScheduledTaskRun_accountId_status_createdAt_idx" ON "ScheduledTaskRun"("accountId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ScheduledTaskRun_machineId_status_idx" ON "ScheduledTaskRun"("machineId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduledTaskRun_taskId_scheduledFor_triggerType_key" ON "ScheduledTaskRun"("taskId", "scheduledFor", "triggerType");

-- AddForeignKey
ALTER TABLE "ScheduledTask" ADD CONSTRAINT "ScheduledTask_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledTaskRun" ADD CONSTRAINT "ScheduledTaskRun_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "ScheduledTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;
