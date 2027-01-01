-- CreateTable
CREATE TABLE "SessionFoldIndex" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "fromSeq" INTEGER NOT NULL,
    "toSeq" INTEGER NOT NULL,
    "anchorSeq" INTEGER NOT NULL,
    "visibleSeqs" INTEGER[],
    "schemaVersion" INTEGER NOT NULL,
    "summaryCiphertext" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SessionFoldIndex_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SessionFoldIndex_sessionId_fromSeq_key" ON "SessionFoldIndex"("sessionId", "fromSeq");

-- CreateIndex
CREATE INDEX "SessionFoldIndex_sessionId_toSeq_idx" ON "SessionFoldIndex"("sessionId", "toSeq" DESC);

-- AddForeignKey
ALTER TABLE "SessionFoldIndex" ADD CONSTRAINT "SessionFoldIndex_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;
