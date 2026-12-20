import { PENDING_STEER_HANDSHAKE_FLAG } from "happy-wire";
import { onShutdown } from "@/utils/shutdown";
import { Fastify } from "./types";
import { buildMachineActivityEphemeral, ClientConnection, eventRouter } from "@/app/events/eventRouter";
import { Server, Socket } from "socket.io";
import { log } from "@/utils/log";
import { auth } from "@/app/auth/auth";
import { decrementWebSocketConnection, incrementWebSocketConnection, websocketEventsCounter } from "../monitoring/metrics2";
import { usageHandler } from "./socket/usageHandler";
import { rpcHandler } from "./socket/rpcHandler";
import { pingHandler } from "./socket/pingHandler";
import { sessionUpdateHandler } from "./socket/sessionUpdateHandler";
import { machineUpdateHandler } from "./socket/machineUpdateHandler";
import { accessKeyHandler } from "./socket/accessKeyHandler";
import { terminalStreamHandler } from "./socket/terminalStreamHandler";
import { emulatorStreamHandler } from "./socket/emulatorStreamHandler";
import { computerStreamHandler } from "./socket/computerStreamHandler";
import { cleanupUserRpcSocket, getOrCreateUserRpcListeners } from "./socket/rpcRegistry";
import { handleSessionCliConnected } from "@/app/session/sessionWakeService";

export function startSocket(app: Fastify) {
    const io = new Server(app.server, {
        cors: {
            origin: "*",
            methods: ["GET", "POST", "OPTIONS"],
            credentials: true,
            allowedHeaders: ["*"]
        },
        transports: ['websocket', 'polling'],
        pingTimeout: 45000,
        pingInterval: 15000,
        // 10MB headroom so 2-4MB emulator keyframes/MJPEG frames survive double base64 + E2EE overhead
        maxHttpBufferSize: 10e6,
        path: '/v1/updates',
        allowUpgrades: true,
        upgradeTimeout: 10000,
        connectTimeout: 20000,
        serveClient: false // Don't serve the client files
    });

    type VerifiedSocketAuth = {
        userId: string;
        clientType: 'session-scoped' | 'user-scoped' | 'machine-scoped' | undefined;
        sessionId: string | undefined;
        machineId: string | undefined;
        supportsMessageReceipt: boolean;
        supportsCallbackLedger: boolean;
        supportsPendingSteer: boolean;
    };

    // Authenticate during the Socket.IO handshake BEFORE acknowledging the connection.
    // Running `await auth.verifyToken` inside `io.on("connection")` left a window where
    // early client events (such as `rpc-register` sent immediately on client `connect`)
    // arrived before `rpcHandler` attached its listeners and were silently dropped.
    io.use(async (socket, next) => {
        log({ module: 'websocket' }, `New connection attempt from socket: ${socket.id}`);
        const token = socket.handshake.auth.token as string;
        const clientType = socket.handshake.auth.clientType as 'session-scoped' | 'user-scoped' | 'machine-scoped' | undefined;
        const sessionId = socket.handshake.auth.sessionId as string | undefined;
        const machineId = socket.handshake.auth.machineId as string | undefined;
        const supportsMessageReceipt = socket.handshake.auth.supportsMessageReceipt === true;
        const supportsCallbackLedger = socket.handshake.auth.supportsCallbackLedger === true;
        const supportsPendingSteer = socket.handshake.auth[PENDING_STEER_HANDSHAKE_FLAG] === true;

        if (!token) {
            log({ module: 'websocket' }, `No token provided`);
            next(new Error('Missing authentication token'));
            return;
        }

        // Validate session-scoped clients have sessionId
        if (clientType === 'session-scoped' && !sessionId) {
            log({ module: 'websocket' }, `Session-scoped client missing sessionId`);
            next(new Error('Session ID required for session-scoped clients'));
            return;
        }

        // Validate machine-scoped clients have machineId
        if (clientType === 'machine-scoped' && !machineId) {
            log({ module: 'websocket' }, `Machine-scoped client missing machineId`);
            next(new Error('Machine ID required for machine-scoped clients'));
            return;
        }

        try {
            const verified = await auth.verifyToken(token);
            if (!verified) {
                log({ module: 'websocket' }, `Invalid token provided`);
                next(new Error('Invalid authentication token'));
                return;
            }

            const userId = verified.userId;
            log({ module: 'websocket' }, `Token verified: ${userId}, clientType: ${clientType || 'user-scoped'}, sessionId: ${sessionId || 'none'}, machineId: ${machineId || 'none'}, socketId: ${socket.id}`);

            socket.data.verifiedAuth = {
                userId,
                clientType,
                sessionId,
                machineId,
                supportsMessageReceipt,
                supportsCallbackLedger,
                supportsPendingSteer,
            } satisfies VerifiedSocketAuth;
            next();
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Token verification failed: ${error}`);
            next(new Error('Invalid authentication token'));
        }
    });

    io.on("connection", (socket) => {
        const verifiedAuth = socket.data.verifiedAuth as VerifiedSocketAuth | undefined;
        if (!verifiedAuth) {
            socket.disconnect();
            return;
        }
        const {
            userId,
            clientType,
            sessionId,
            machineId,
            supportsMessageReceipt,
            supportsCallbackLedger,
            supportsPendingSteer,
        } = verifiedAuth;

        // Store connection based on type
        const metadata = { clientType: clientType || 'user-scoped', sessionId, machineId };
        let connection: ClientConnection;
        if (metadata.clientType === 'session-scoped' && sessionId) {
            connection = {
                connectionType: 'session-scoped',
                socket,
                userId,
                sessionId,
                supportsMessageReceipt,
                supportsCallbackLedger,
                supportsPendingSteer
            };
        } else if (metadata.clientType === 'machine-scoped' && machineId) {
            connection = {
                connectionType: 'machine-scoped',
                socket,
                userId,
                machineId
            };
        } else {
            connection = {
                connectionType: 'user-scoped',
                socket,
                userId
            };
        }
        eventRouter.addConnection(userId, connection);
        incrementWebSocketConnection(connection.connectionType);

        if (connection.connectionType === 'session-scoped') {
            void handleSessionCliConnected(userId, connection.sessionId);
        }

        // Broadcast daemon online status
        if (connection.connectionType === 'machine-scoped') {
            // Broadcast daemon online
            const machineActivity = buildMachineActivityEphemeral(machineId!, true, Date.now());
            eventRouter.emitEphemeral({
                userId,
                payload: machineActivity,
                recipientFilter: { type: 'user-scoped-only' }
            });
        }

        socket.on('disconnect', () => {
            websocketEventsCounter.inc({ event_type: 'disconnect' });

            // Cleanup connections
            eventRouter.removeConnection(userId, connection);
            decrementWebSocketConnection(connection.connectionType);

            log({ module: 'websocket' }, `User disconnected: ${userId}`);

            // Broadcast daemon offline status
            if (connection.connectionType === 'machine-scoped') {
                const machineActivity = buildMachineActivityEphemeral(connection.machineId, false, Date.now());
                eventRouter.emitEphemeral({
                    userId,
                    payload: machineActivity,
                    recipientFilter: { type: 'user-scoped-only' }
                });
            }

            cleanupUserRpcSocket(userId, socket);
        });

        // Handlers
        const userRpcListeners = getOrCreateUserRpcListeners(userId);
        rpcHandler(userId, socket, userRpcListeners);
        usageHandler(userId, socket);
        sessionUpdateHandler(userId, socket, connection);
        pingHandler(socket);
        machineUpdateHandler(userId, socket);
        accessKeyHandler(userId, socket);
        terminalStreamHandler(userId, socket, connection);
        emulatorStreamHandler(userId, socket, connection);
        computerStreamHandler(userId, socket, connection);

        // Ready
        log({ module: 'websocket' }, `User connected: ${userId}`);
    });

    onShutdown('api', async () => {
        await io.close();
    });
}
