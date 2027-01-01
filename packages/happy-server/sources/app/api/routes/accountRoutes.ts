import { eventRouter, buildUpdateAccountUpdate } from "@/app/events/eventRouter";
import { db } from "@/storage/db";
import { Fastify } from "../types";
import { getPublicUrl } from "@/storage/files";
import { z } from "zod";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import { allocateUserSeq } from "@/storage/seq";
import { log } from "@/utils/log";
import { AccountProfile } from "@/types";
import {
    resolveUsageProviders,
    UsageQueryRequestSchema,
    UsageSyncRequestSchema,
} from "happy-wire";
import { aggregateUsageBucketRows, computeLocalBucketTimestampSeconds } from "./usageAggregation";

export function accountRoutes(app: Fastify) {
    app.get('/v1/account/profile', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const userId = request.userId;
        const user = await db.account.findUniqueOrThrow({
            where: { id: userId },
            select: {
                firstName: true,
                lastName: true,
                username: true,
                avatar: true,
                githubUser: true
            }
        });
        const connectedVendors = new Set((await db.serviceAccountToken.findMany({ where: { accountId: userId } })).map(t => t.vendor));
        const avatar = (user.avatar && typeof user.avatar === 'object' && 'path' in user.avatar)
            ? user.avatar as { path: string; width?: number; height?: number; thumbhash?: string }
            : null;
        return reply.send({
            id: userId,
            timestamp: Date.now(),
            firstName: user.firstName,
            lastName: user.lastName,
            username: user.username,
            avatar: avatar ? { ...avatar, url: getPublicUrl(avatar.path) } : null,
            github: user.githubUser ? user.githubUser.profile : null,
            connectedServices: Array.from(connectedVendors)
        });
    });

    // Get Account Settings API
    app.get('/v1/account/settings', {
        preHandler: app.authenticate,
        schema: {
            response: {
                200: z.object({
                    settings: z.string().nullable(),
                    settingsVersion: z.number()
                }),
                500: z.object({
                    error: z.literal('Failed to get account settings')
                })
            }
        }
    }, async (request, reply) => {
        try {
            const user = await db.account.findUnique({
                where: { id: request.userId },
                select: { settings: true, settingsVersion: true }
            });

            if (!user) {
                return reply.code(500).send({ error: 'Failed to get account settings' });
            }

            return reply.send({
                settings: user.settings,
                settingsVersion: user.settingsVersion
            });
        } catch (error) {
            return reply.code(500).send({ error: 'Failed to get account settings' });
        }
    });

    // Update Account Settings API
    app.post('/v1/account/settings', {
        schema: {
            body: z.object({
                settings: z.string().nullable(),
                expectedVersion: z.number().int().min(0)
            }),
            response: {
                200: z.union([z.object({
                    success: z.literal(true),
                    version: z.number()
                }), z.object({
                    success: z.literal(false),
                    error: z.literal('version-mismatch'),
                    currentVersion: z.number(),
                    currentSettings: z.string().nullable()
                })]),
                500: z.object({
                    success: z.literal(false),
                    error: z.literal('Failed to update account settings')
                })
            }
        },
        preHandler: app.authenticate
    }, async (request, reply) => {
        const userId = request.userId;
        const { settings, expectedVersion } = request.body;

        try {
            // Get current user data for version check
            const currentUser = await db.account.findUnique({
                where: { id: userId },
                select: { settings: true, settingsVersion: true }
            });

            if (!currentUser) {
                return reply.code(500).send({
                    success: false,
                    error: 'Failed to update account settings'
                });
            }

            // Check current version
            if (currentUser.settingsVersion !== expectedVersion) {
                return reply.code(200).send({
                    success: false,
                    error: 'version-mismatch',
                    currentVersion: currentUser.settingsVersion,
                    currentSettings: currentUser.settings
                });
            }

            // Update settings with version check
            const { count } = await db.account.updateMany({
                where: {
                    id: userId,
                    settingsVersion: expectedVersion
                },
                data: {
                    settings: settings,
                    settingsVersion: expectedVersion + 1,
                    updatedAt: new Date()
                }
            });

            if (count === 0) {
                // Re-fetch to get current version
                const account = await db.account.findUnique({
                    where: { id: userId }
                });
                return reply.code(200).send({
                    success: false,
                    error: 'version-mismatch',
                    currentVersion: account?.settingsVersion || 0,
                    currentSettings: account?.settings || null
                });
            }

            // Generate update for connected clients
            const updSeq = await allocateUserSeq(userId);
            const settingsUpdate = {
                value: settings,
                version: expectedVersion + 1
            };

            // Send account update to user-scoped connections only
            const updatePayload = buildUpdateAccountUpdate(userId, { settings: settingsUpdate }, updSeq, randomKeyNaked(12));
            eventRouter.emitUpdate({
                userId,
                payload: updatePayload,
                recipientFilter: { type: 'user-scoped-only' }
            });

            return reply.send({
                success: true,
                version: expectedVersion + 1
            });
        } catch (error) {
            log({ module: 'api', level: 'error' }, `Failed to update account settings: ${error}`);
            return reply.code(500).send({
                success: false,
                error: 'Failed to update account settings'
            });
        }
    });

    app.post('/v1/usage/sync', {
        schema: {
            body: UsageSyncRequestSchema,
        },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const userId = request.userId;
        const { machineId, buckets } = request.body;

        try {
            const machine = await db.machine.findUnique({
                where: {
                    accountId_id: {
                        accountId: userId,
                        id: machineId,
                    },
                },
                select: { id: true },
            });

            if (!machine) {
                return reply.code(404).send({ success: false, error: 'Machine not found' });
            }

            if (buckets.length > 0) {
                await db.$transaction(
                    buckets.map((bucket) => {
                        const bucketStart = new Date(bucket.bucketStart * 1000);
                        const data: PrismaJson.UsageReportData = {
                            tokens: bucket.tokens,
                            cost: bucket.cost,
                        };
                        return db.usageBucket.upsert({
                            where: {
                                accountId_machineId_provider_bucketStart: {
                                    accountId: userId,
                                    machineId,
                                    provider: bucket.provider,
                                    bucketStart,
                                },
                            },
                            update: { data },
                            create: {
                                accountId: userId,
                                machineId,
                                provider: bucket.provider,
                                bucketStart,
                                data,
                            },
                        });
                    }),
                );
            }

            return reply.send({
                success: true,
                upserted: buckets.length,
            });
        } catch (error) {
            log({ module: 'api', level: 'error' }, `Failed to sync usage buckets: ${error}`);
            return reply.code(500).send({ success: false, error: 'Failed to sync usage buckets' });
        }
    });

    app.post('/v1/usage/query', {
        schema: {
            body: UsageQueryRequestSchema,
        },
        preHandler: app.authenticate
    }, async (request, reply) => {
        const userId = request.userId;
        const {
            sessionId,
            startTime,
            endTime,
            groupBy,
            keys,
            providers,
            machineIds,
            timezoneOffsetMinutes,
        } = request.body;
        const actualGroupBy = groupBy || 'day';
        const tzOffset = timezoneOffsetMinutes ?? 0;

        try {
            // Account-wide queries use accurate local-log UsageBucket rows once any daemon has synced.
            if (!sessionId) {
                const resolvedProviders = resolveUsageProviders(providers, keys);
                const bucketWhere: {
                    accountId: string;
                    provider?: { in: string[] };
                    machineId?: { in: string[] };
                    bucketStart?: { gte?: Date; lte?: Date };
                } = {
                    accountId: userId,
                };

                if (resolvedProviders && resolvedProviders.length > 0) {
                    bucketWhere.provider = { in: resolvedProviders };
                }
                if (machineIds && machineIds.length > 0) {
                    bucketWhere.machineId = { in: machineIds };
                }
                if (startTime || endTime) {
                    bucketWhere.bucketStart = {};
                    if (startTime) {
                        bucketWhere.bucketStart.gte = new Date(Math.floor(startTime / 3600) * 3600 * 1000);
                    }
                    if (endTime) {
                        bucketWhere.bucketStart.lte = new Date(endTime * 1000);
                    }
                }

                const bucketRows = await db.usageBucket.findMany({
                    where: bucketWhere,
                    orderBy: { bucketStart: 'asc' },
                    select: {
                        bucketStart: true,
                        data: true,
                    },
                });

                const hasAnyBuckets =
                    bucketRows.length > 0 ||
                    (await db.usageBucket.findFirst({
                        where: { accountId: userId },
                        select: { id: true },
                    })) !== null;

                if (hasAnyBuckets) {
                    const aggregated = aggregateUsageBucketRows(
                        bucketRows.map((row) => ({
                            bucketStart: row.bucketStart,
                            data: row.data as PrismaJson.UsageReportData,
                        })),
                        actualGroupBy,
                        tzOffset,
                    );
                    const minLocalBucketTs =
                        startTime && actualGroupBy !== 'hour'
                            ? computeLocalBucketTimestampSeconds(startTime * 1000, actualGroupBy, tzOffset)
                            : null;
                    const result =
                        minLocalBucketTs !== null
                            ? aggregated.filter((point) => point.timestamp >= minLocalBucketTs)
                            : aggregated;
                    return reply.send({
                        usage: result,
                        groupBy: actualGroupBy,
                        totalReports: bucketRows.length,
                        source: 'buckets',
                    });
                }
            }

            // Legacy fallback: per-session queries or accounts with no synced UsageBucket rows yet
            const where: {
                accountId: string;
                sessionId?: string | null;
                key?: { in: string[] };
                updatedAt?: {
                    gte?: Date;
                    lte?: Date;
                };
            } = {
                accountId: userId
            };

            if (keys && keys.length > 0) {
                where.key = { in: keys };
            } else if (providers && providers.length > 0) {
                where.key = { in: providers.map((p) => `${p}-session`) };
            }

            if (sessionId) {
                // Verify session belongs to user
                const session = await db.session.findFirst({
                    where: {
                        id: sessionId,
                        accountId: userId
                    }
                });
                if (!session) {
                    return reply.code(404).send({ error: 'Session not found' });
                }
                where.sessionId = sessionId;
            }

            if (startTime || endTime) {
                where.updatedAt = {};
                if (startTime) {
                    where.updatedAt.gte = new Date(startTime * 1000);
                }
                if (endTime) {
                    where.updatedAt.lte = new Date(endTime * 1000);
                }
            }

            // Fetch usage reports
            const reports = await db.usageReport.findMany({
                where,
                orderBy: {
                    updatedAt: 'desc'
                }
            });

            const result = aggregateUsageBucketRows(
                reports.map((report) => ({
                    bucketStart: report.updatedAt,
                    data: report.data as PrismaJson.UsageReportData,
                })),
                actualGroupBy,
                tzOffset,
            );

            return reply.send({
                usage: result,
                groupBy: actualGroupBy,
                totalReports: reports.length,
                source: 'legacy',
            });
        } catch (error) {
            log({ module: 'api', level: 'error' }, `Failed to query usage reports: ${error}`);
            return reply.code(500).send({ error: 'Failed to query usage reports' });
        }
    });
}
