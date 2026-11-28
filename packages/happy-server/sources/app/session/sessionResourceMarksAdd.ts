import { inTx } from "@/storage/inTx";
import { Prisma } from "@prisma/client";

/**
 * Record that a client read every record of a session from `fromSeq` to `toSeq` and found the
 * resources (images, files, previews, failed tool results) on `seqs`. Those records get the
 * `resource` landmark unless they already carry another one, which a reader of landmarks sees
 * anyway, and the session's marked range grows to cover the new one.
 *
 * The marked range stays one unbroken span: a range that neither touches nor overlaps it is
 * refused, since the gap between them would be listed as read when nobody read it. Sending the
 * same range again changes nothing, so a client may retry. Written in SQL so neither the session's
 * nor the records' updatedAt moves: marking is bookkeeping, not a change anyone should see.
 *
 * Returns false when the range was refused.
 */
export async function sessionResourceMarksAdd(sessionId: string, fromSeq: number, toSeq: number, seqs: number[]): Promise<boolean> {
    return inTx(async (tx) => {
        const session = await tx.session.findUnique({
            where: { id: sessionId },
            select: { resourceMarksFromSeq: true, resourceMarksToSeq: true },
        });
        if (!session) return false;
        const { resourceMarksFromSeq: from, resourceMarksToSeq: to } = session;
        if (from !== null && to !== null && (fromSeq > to + 1 || toSeq < from - 1)) return false;

        const marked = seqs.filter((seq) => seq >= fromSeq && seq <= toSeq);
        if (marked.length > 0) {
            await tx.$executeRaw`
                UPDATE "SessionMessage" SET "landmark" = 'resource'
                WHERE "sessionId" = ${sessionId} AND "landmark" IS NULL AND "seq" IN (${Prisma.join(marked)})`;
        }
        await tx.$executeRaw`
            UPDATE "Session" SET
                "resourceMarksFromSeq" = ${from === null ? fromSeq : Math.min(from, fromSeq)},
                "resourceMarksToSeq" = ${to === null ? toSeq : Math.max(to, toSeq)}
            WHERE "id" = ${sessionId}`;
        return true;
    });
}
