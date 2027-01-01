import { z } from 'zod';
import { GitHubProfileSchema, ImageRefSchema } from './profile';
import { RelationshipStatusSchema } from './friendTypes';
import { FeedBodySchema } from './feedTypes';

//
// Encrypted message
//

export const ApiMessageSchema = z.object({
    id: z.string(),
    seq: z.number(),
    localId: z.string().nullish(),
    content: z.object({
        t: z.literal('encrypted'),
        c: z.string(), // Base64 encoded encrypted content
    }),
    createdAt: z.number(),
    sentBy: z.string().nullish(),
    sentByName: z.string().nullish(),
    deliveryIssue: z.object({
        status: z.enum(['waiting', 'error']),
        reason: z.string().nullable(),
    }).nullish(),
    updatedAt: z.number().optional(),
});

export type ApiMessage = z.infer<typeof ApiMessageSchema>;

export const ApiSentMessageSchema = z.object({
    id: z.string(),
    seq: z.number(),
    localId: z.string().nullish(),
    sentBy: z.string().nullish(),
    sentByName: z.string().nullish(),
    createdAt: z.number(),
    updatedAt: z.number(),
});

export type ApiSentMessage = z.infer<typeof ApiSentMessageSchema>;

export const ApiPendingMessageSchema = z.object({
    id: z.string(),
    localId: z.string(),
    content: z.object({
        t: z.literal('encrypted'),
        c: z.string(),
    }),
    sentBy: z.string().nullable(),
    sentByName: z.string().nullable(),
    trackCliDelivery: z.boolean(),
    pinnedAt: z.number().nullable(),
    pausedAt: z.number().nullable().default(null),
    deliverAt: z.number().nullable().default(null),
    steeringAt: z.number().nullable().default(null),
    createdAt: z.number(),
    updatedAt: z.number(),
});

export type ApiPendingMessage = z.infer<typeof ApiPendingMessageSchema>;

export const ApiPendingMessagesResponseSchema = z.object({
    messages: z.array(ApiPendingMessageSchema),
});

export const ApiScheduledSessionsResponseSchema = z.object({
    sessions: z.array(z.object({
        sessionId: z.string(),
        nextDeliverAt: z.number(),
    })),
});

export const ApiSendOrQueueResponseSchema = z.discriminatedUnion('mode', [
    z.object({
        mode: z.literal('sent'),
        message: ApiSentMessageSchema,
    }),
    z.object({
        mode: z.literal('queued'),
        pending: ApiPendingMessageSchema,
        dispatched: z.boolean().optional(),
    }),
    z.object({
        mode: z.literal('scheduled'),
        pending: ApiPendingMessageSchema,
    }),
]);

export type ApiSendOrQueueResponse = z.infer<typeof ApiSendOrQueueResponseSchema>;

//
// Updates
//

export const ApiUpdateNewMessageSchema = z.object({
    t: z.literal('new-message'),
    sid: z.string(), // Session ID
    message: ApiMessageSchema
});

export const ApiUpdateNewSessionSchema = z.object({
    t: z.literal('new-session'),
    id: z.string(), // Session ID
    createdAt: z.number(),
    updatedAt: z.number(),
});

export const ApiDeleteSessionSchema = z.object({
    t: z.literal('delete-session'),
    sid: z.string(), // Session ID
});

export const ApiUpdateSessionStateSchema = z.object({
    t: z.literal('update-session'),
    id: z.string(),
    agentState: z.object({
        version: z.number(),
        value: z.string()
    }).nullish(),
    metadata: z.object({
        version: z.number(),
        value: z.string()
    }).nullish(),
    capabilities: z.object({
        version: z.number(),
        value: z.string()
    }).nullish(),
});

export const ApiUpdateAccountSchema = z.object({
    t: z.literal('update-account'),
    id: z.string(),
    settings: z.object({
        value: z.string().nullish(),
        version: z.number()
    }).nullish(),
    firstName: z.string().nullish(),
    lastName: z.string().nullish(),
    avatar: ImageRefSchema.nullish(),
    github: GitHubProfileSchema.nullish(),
});

export const ApiNewMachineSchema = z.object({
    t: z.literal('new-machine'),
    machineId: z.string(),
});

export const ApiUpdateMachineStateSchema = z.object({
    t: z.literal('update-machine'),
    machineId: z.string(),  // Changed from 'id' to 'machineId' for clarity
    metadata: z.object({
        version: z.number(),
        value: z.string() // Encrypted, client decrypts
    }).nullish(),
    daemonState: z.object({
        version: z.number(),
        value: z.string() // Encrypted, client decrypts
    }).nullish(),
    active: z.boolean().optional(),
    activeAt: z.number().optional()
});

// Relationship update schema (matches server's buildRelationshipUpdatedEvent format)
export const ApiRelationshipUpdatedSchema = z.object({
    t: z.literal('relationship-updated'),
    uid: z.string(),
    status: RelationshipStatusSchema,
    timestamp: z.number()
});

// Feed update schemas
export const ApiNewFeedPostSchema = z.object({
    t: z.literal('new-feed-post'),
    id: z.string(),
    body: FeedBodySchema,
    cursor: z.string(),
    createdAt: z.number(),
    repeatKey: z.string().nullable().optional(),
    badge: z.boolean().optional(),
    meta: z.record(z.unknown()).nullable().optional()
});

export const ApiUpdateFeedPostSchema = z.object({
    t: z.literal('update-feed-post'),
    id: z.string(),
    badge: z.boolean(),
    meta: z.record(z.unknown()).nullable().optional(),
});

export const ApiDeleteFeedPostSchema = z.object({
    t: z.literal('delete-feed-post'),
    id: z.string(),
});

export const ApiMarkAllFeedReadSchema = z.object({
    t: z.literal('mark-all-feed-read'),
});

export const ApiDeleteReadFeedSchema = z.object({
    t: z.literal('delete-read-feed'),
});

// KV batch update schema - kept for protocol compatibility (server may still emit these)
export const ApiKvBatchUpdateSchema = z.object({
    t: z.literal('kv-batch-update'),
    changes: z.array(z.object({
        key: z.string(),
        value: z.string().nullable(),
        version: z.number()
    }))
});

// Session sharing update schemas
export const ApiSessionSharedSchema = z.object({
    t: z.literal('session-shared'),
    sessionId: z.string(),
    shareId: z.string(),
    sharedBy: z.object({
        id: z.string(),
        firstName: z.string().nullable(),
        lastName: z.string().nullable(),
        username: z.string().nullable(),
        avatar: z.any().nullable(),
    }),
    accessLevel: z.enum(['view', 'edit', 'admin']),
    encryptedDataKey: z.string(),
    createdAt: z.number(),
});

export const ApiSessionShareUpdatedSchema = z.object({
    t: z.literal('session-share-updated'),
    sessionId: z.string(),
    shareId: z.string(),
    accessLevel: z.enum(['view', 'edit', 'admin']),
    updatedAt: z.number(),
});

export const ApiSessionShareRevokedSchema = z.object({
    t: z.literal('session-share-revoked'),
    sessionId: z.string(),
    shareId: z.string(),
});

// Public share event schemas
export const ApiPublicShareCreatedSchema = z.object({
    t: z.literal('public-share-created'),
    sessionId: z.string(),
    publicShareId: z.string(),
    token: z.string(),
    expiresAt: z.number().nullable(),
    maxUses: z.number().nullable(),
    isConsentRequired: z.boolean(),
    createdAt: z.number(),
});

export const ApiPublicShareUpdatedSchema = z.object({
    t: z.literal('public-share-updated'),
    sessionId: z.string(),
    publicShareId: z.string(),
    expiresAt: z.number().nullable(),
    maxUses: z.number().nullable(),
    isConsentRequired: z.boolean(),
    updatedAt: z.number(),
});

export const ApiPublicShareDeletedSchema = z.object({
    t: z.literal('public-share-deleted'),
    sessionId: z.string(),
});

export const ApiUpdateSchema = z.discriminatedUnion('t', [
    ApiUpdateNewMessageSchema,
    ApiUpdateNewSessionSchema,
    ApiDeleteSessionSchema,
    ApiUpdateSessionStateSchema,
    ApiUpdateAccountSchema,
    ApiNewMachineSchema,
    ApiUpdateMachineStateSchema,
    ApiRelationshipUpdatedSchema,
    ApiNewFeedPostSchema,
    ApiUpdateFeedPostSchema,
    ApiDeleteFeedPostSchema,
    ApiMarkAllFeedReadSchema,
    ApiDeleteReadFeedSchema,
    ApiKvBatchUpdateSchema,
    ApiSessionSharedSchema,
    ApiSessionShareUpdatedSchema,
    ApiSessionShareRevokedSchema,
    ApiPublicShareCreatedSchema,
    ApiPublicShareUpdatedSchema,
    ApiPublicShareDeletedSchema,
]);

export type ApiUpdateNewMessage = z.infer<typeof ApiUpdateNewMessageSchema>;
export type ApiRelationshipUpdated = z.infer<typeof ApiRelationshipUpdatedSchema>;
export type ApiUpdate = z.infer<typeof ApiUpdateSchema>;

//
// API update container
//

export const ApiUpdateContainerSchema = z.object({
    id: z.string(),
    seq: z.number(),
    body: ApiUpdateSchema,
    createdAt: z.number(),
});

export type ApiUpdateContainer = z.infer<typeof ApiUpdateContainerSchema>;

//
// Ephemeral update
//

export const ApiEphemeralActivityUpdateSchema = z.object({
    type: z.literal('activity'),
    id: z.string(),
    active: z.boolean(),
    activeAt: z.number(),
    thinking: z.boolean(),
    hibernated: z.boolean().optional(),
    hibernatedAt: z.number().nullable().optional(),
});

const usageMetricMapSchema = z.object({
    total: z.number(),
}).catchall(z.number());

export const ApiEphemeralUsageUpdateSchema = z.object({
    type: z.literal('usage'),
    id: z.string(),
    key: z.string(),
    timestamp: z.number(),
    tokens: usageMetricMapSchema,
    cost: usageMetricMapSchema,
});

export const ApiEphemeralMessageSyncingSchema = z.object({
    type: z.literal('message-syncing'),
    id: z.string(), // session id
    count: z.number(),
});

export const ApiEphemeralMessageSyncedSchema = z.object({
    type: z.literal('message-synced'),
    id: z.string(), // session id
    count: z.number(),
});

export const ApiEphemeralMessageErrorSchema = z.object({
    type: z.literal('message-errored'),
    id: z.string(), // session id
    error: z.string(),
});

export const ApiEphemeralMessageDeliveryErrorSchema = z.object({
    type: z.literal('message-delivery-error'),
    sid: z.string(),
    messageId: z.string(),
    localId: z.string().nullable().optional(),
    error: z.string(),
});

export const ApiEphemeralMessageDeliveryClearedSchema = z.object({
    type: z.literal('message-delivery-cleared'),
    sid: z.string(),
    messageId: z.string(),
    localId: z.string().nullable().optional(),
});

export const ApiEphemeralPendingMessageUpsertSchema = z.object({
    type: z.literal('pending-message-upsert'),
    sid: z.string(),
    pending: ApiPendingMessageSchema,
});

export const ApiEphemeralPendingMessageDeleteSchema = z.object({
    type: z.literal('pending-message-delete'),
    sid: z.string(),
    pendingId: z.string(),
});

export const ApiEphemeralMachineActivityUpdateSchema = z.object({
    type: z.literal('machine-activity'),
    id: z.string(), // machine id
    active: z.boolean(),
    activeAt: z.number(),
});

export const ApiEphemeralOrchestratorActivitySchema = z.object({
    type: z.literal('orchestrator-activity'),
    controllerSessionId: z.string(),
    activity: z.record(z.string(), z.array(z.string())),
    totalRunCount: z.number().optional(),
});

export const ApiEphemeralOrchestratorRunTerminalSchema = z.object({
    type: z.literal('orchestrator-run-terminal'),
    runId: z.string(),
    status: z.string(),
    title: z.string(),
});

export const ApiEphemeralMachineStatusSchema = z.object({
    type: z.literal('machine-status'),
    machineId: z.string(),
    online: z.boolean(),
    timestamp: z.number(),
});

export const ApiEphemeralScheduledTaskUpdatedSchema = z.object({
    type: z.literal('scheduled-task-updated'),
    taskId: z.string(),
    action: z.enum(['created', 'updated', 'deleted']),
    lastViewedAt: z.string().optional(),
});

export const ApiEphemeralScheduledTaskRunUpdatedSchema = z.object({
    type: z.literal('scheduled-task-run-updated'),
    taskId: z.string(),
    runId: z.string(),
    status: z.string(),
    sessionId: z.string().nullable().optional(),
});

export const ApiEphemeralSubsessionCallbackSchema = z.object({
    type: z.literal('subsession-callback'),
    subsessionId: z.string(),
    parentSessionId: z.string(),
    status: z.string(),
    endedAt: z.string(),
});

export const ApiEphemeralUpdateSchema = z.union([
    ApiEphemeralActivityUpdateSchema,
    ApiEphemeralUsageUpdateSchema,
    ApiEphemeralMessageSyncingSchema,
    ApiEphemeralMessageSyncedSchema,
    ApiEphemeralMessageErrorSchema,
    ApiEphemeralMessageDeliveryErrorSchema,
    ApiEphemeralMessageDeliveryClearedSchema,
    ApiEphemeralPendingMessageUpsertSchema,
    ApiEphemeralPendingMessageDeleteSchema,
    ApiEphemeralMachineActivityUpdateSchema,
    ApiEphemeralOrchestratorActivitySchema,
    ApiEphemeralOrchestratorRunTerminalSchema,
    ApiEphemeralMachineStatusSchema,
    ApiEphemeralScheduledTaskUpdatedSchema,
    ApiEphemeralScheduledTaskRunUpdatedSchema,
    ApiEphemeralSubsessionCallbackSchema,
]);

export type ApiEphemeralActivityUpdate = z.infer<typeof ApiEphemeralActivityUpdateSchema>;
export type ApiEphemeralMessageSyncingUpdate = z.infer<typeof ApiEphemeralMessageSyncingSchema>;
export type ApiEphemeralMessageSyncedUpdate = z.infer<typeof ApiEphemeralMessageSyncedSchema>;
export type ApiEphemeralMessageErrorUpdate = z.infer<typeof ApiEphemeralMessageErrorSchema>;
export type ApiEphemeralMessageDeliveryErrorUpdate = z.infer<typeof ApiEphemeralMessageDeliveryErrorSchema>;
export type ApiEphemeralMessageDeliveryClearedUpdate = z.infer<typeof ApiEphemeralMessageDeliveryClearedSchema>;
export type ApiEphemeralPendingMessageUpsertUpdate = z.infer<typeof ApiEphemeralPendingMessageUpsertSchema>;
export type ApiEphemeralPendingMessageDeleteUpdate = z.infer<typeof ApiEphemeralPendingMessageDeleteSchema>;
export type ApiEphemeralOrchestratorRunTerminalUpdate = z.infer<typeof ApiEphemeralOrchestratorRunTerminalSchema>;
export type ApiEphemeralMachineStatusUpdate = z.infer<typeof ApiEphemeralMachineStatusSchema>;
export type ApiEphemeralSubsessionCallbackUpdate = z.infer<typeof ApiEphemeralSubsessionCallbackSchema>;
export type ApiEphemeralUpdate = z.infer<typeof ApiEphemeralUpdateSchema>;

// Machine metadata updates use Partial<MachineMetadata> from storageTypes
// This matches how session metadata updates work
