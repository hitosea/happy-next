-- AlterTable
ALTER TABLE "Session" ADD COLUMN "botDataKey" TEXT;

-- AlterTable
ALTER TABLE "Machine" ADD COLUMN "botDomainKey" TEXT;

-- AlterTable
ALTER TABLE "ScheduledTask" ADD COLUMN "botId" TEXT,
ADD COLUMN "botRunMode" TEXT;

-- CreateTable
CREATE TABLE "Bot" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "hostMachineId" TEXT,
    "defaultAgent" TEXT NOT NULL DEFAULT 'claude',
    "scopeMode" TEXT NOT NULL DEFAULT 'global',
    "status" TEXT NOT NULL DEFAULT 'active',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "homeSessionId" TEXT,
    "soulArtifactId" TEXT,
    "memoryArtifactId" TEXT,
    "nextItemSeq" INTEGER NOT NULL DEFAULT 1,
    "sealedConfig" TEXT NOT NULL,
    "configVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotSessionWatch" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'observe',
    "manageState" TEXT NOT NULL DEFAULT 'active',
    "events" JSONB NOT NULL,
    "autoTurnCount" INTEGER NOT NULL DEFAULT 0,
    "maxAutoTurns" INTEGER NOT NULL DEFAULT 6,
    "lastEventSeq" INTEGER NOT NULL DEFAULT 0,
    "pendingDigest" JSONB,
    "scopedDataKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotSessionWatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotItem" (
    "id" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'working',
    "linkedSessionId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "sealedBody" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotItemEvent" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "authorKind" TEXT NOT NULL,
    "requestId" TEXT,
    "mailState" TEXT NOT NULL DEFAULT 'none',
    "mailDeliveredAt" TIMESTAMP(3),
    "sealedPayload" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotItemEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ScheduledTask_accountId_botId_idx" ON "ScheduledTask"("accountId", "botId");

-- CreateIndex
CREATE UNIQUE INDEX "Bot_accountId_slug_key" ON "Bot"("accountId", "slug");

-- CreateIndex
CREATE INDEX "Bot_accountId_status_sortOrder_idx" ON "Bot"("accountId", "status", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "BotSessionWatch_botId_sessionId_key" ON "BotSessionWatch"("botId", "sessionId");

-- CreateIndex
CREATE INDEX "BotSessionWatch_sessionId_mode_manageState_idx" ON "BotSessionWatch"("sessionId", "mode", "manageState");

-- CreateIndex
CREATE INDEX "BotSessionWatch_botId_updatedAt_idx" ON "BotSessionWatch"("botId", "updatedAt" DESC);

-- Partial unique index: hard single-writer guarantee per session
CREATE UNIQUE INDEX "BotSessionWatch_single_manager_idx"
    ON "BotSessionWatch"("sessionId")
    WHERE "mode" = 'manage';

-- CreateIndex
CREATE UNIQUE INDEX "BotItem_botId_seq_key" ON "BotItem"("botId", "seq");

-- CreateIndex
CREATE INDEX "BotItem_botId_status_updatedAt_idx" ON "BotItem"("botId", "status", "updatedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "BotItemEvent_itemId_requestId_key" ON "BotItemEvent"("itemId", "requestId");

-- CreateIndex
CREATE INDEX "BotItemEvent_itemId_createdAt_idx" ON "BotItemEvent"("itemId", "createdAt");

-- CreateIndex
CREATE INDEX "BotItemEvent_mailState_createdAt_idx" ON "BotItemEvent"("mailState", "createdAt");

-- AddForeignKey
ALTER TABLE "Bot" ADD CONSTRAINT "Bot_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotSessionWatch" ADD CONSTRAINT "BotSessionWatch_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotItem" ADD CONSTRAINT "BotItem_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotItemEvent" ADD CONSTRAINT "BotItemEvent_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "BotItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
